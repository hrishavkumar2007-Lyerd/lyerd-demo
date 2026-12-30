import { WebSocketServer } from 'ws';
import { verifyToken } from './auth.js';
import { createMessage, rateLimit } from './chat.js';
import { loadAccess, requireMember } from './permissions.js';

const SIGNAL_LIMIT = 20_000;

function safeSend(ws, payload) {
  if (ws.readyState === 1) ws.send(JSON.stringify(payload));
}

function signalIsValid(signal) {
  if (!signal || typeof signal !== 'object') return false;
  if (signal.kind === 'offer' || signal.kind === 'answer') {
    const sdp = signal.sdp;
    return Boolean(sdp) && typeof sdp.type === 'string' && typeof sdp.sdp === 'string' && sdp.sdp.length < SIGNAL_LIMIT;
  }
  if (signal.kind === 'ice') {
    if (signal.candidate == null) return true;
    try {
      return JSON.stringify(signal.candidate).length < SIGNAL_LIMIT;
    } catch {
      return false;
    }
  }
  return false;
}

export function createHub({ db, server }) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  const sockets = new Set();
  const byUser = new Map();
  const voice = new Map();
  const watchers = new Map();
  const subs = new Map();

  function sendToUser(userId, payload) {
    for (const ws of byUser.get(userId) || []) safeSend(ws, payload);
  }

  function sendAll(payload) {
    for (const ws of sockets) safeSend(ws, payload);
  }

  function isOnline(userId) {
    return (byUser.get(userId)?.size || 0) > 0;
  }

  function visibleStatus(userRow) {
    if (!userRow) return 'offline';
    if (userRow.status === 'invisible') return 'offline';
    if (!isOnline(userRow.id)) return 'offline';
    return userRow.status;
  }

  function presenceSnapshot() {
    const statuses = {};
    for (const userId of byUser.keys()) {
      const row = db.prepare('SELECT id, status FROM users WHERE id = ?').get(userId);
      if (row) statuses[userId] = visibleStatus(row);
    }
    return statuses;
  }

  function broadcastPresence(userRow) {
    sendAll({ type: 'presence', userId: userRow.id, status: visibleStatus(userRow) });
    sendToUser(userRow.id, { type: 'presence:self', status: userRow.status });
  }

  function broadcastProfile(userRow) {
    sendAll({
      type: 'profile',
      userId: userRow.id,
      displayName: userRow.display_name,
      status: visibleStatus(userRow),
    });
    broadcastPresence(userRow);
  }

  function broadcastServer(serverId, payload) {
    const members = db.prepare('SELECT user_id FROM memberships WHERE server_id = ?').all(serverId);
    for (const member of members) sendToUser(member.user_id, payload);
  }

  function voiceSnapshot(channelId) {
    const room = voice.get(channelId) || new Map();
    const channel = db.prepare('SELECT server_id FROM channels WHERE id = ?').get(channelId);
    const participants = [];
    for (const [userId, info] of room) {
      const user = db.prepare('SELECT id, display_name FROM users WHERE id = ?').get(userId);
      const muted = channel
        ? db.prepare('SELECT 1 FROM voice_mutes WHERE server_id = ? AND user_id = ?').get(channel.server_id, userId)
        : null;
      participants.push({
        userId,
        displayName: user?.display_name || 'Fan',
        selfMuted: Boolean(info.selfMuted),
        listenOnly: Boolean(info.listenOnly),
        serverMuted: Boolean(muted),
      });
    }
    participants.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId));
    return participants;
  }

  function emitVoice(channelId) {
    const channel = db.prepare('SELECT id, server_id FROM channels WHERE id = ?').get(channelId);
    if (!channel) return;
    const payload = {
      type: 'voice:state',
      serverId: channel.server_id,
      channelId,
      participants: voiceSnapshot(channelId),
    };
    const room = voice.get(channelId);
    if (room) {
      for (const userId of room.keys()) sendToUser(userId, payload);
    }
    for (const ws of watchers.get(channel.server_id) || []) safeSend(ws, payload);
  }

  function leaveVoice(channelId, userId) {
    const room = voice.get(channelId);
    if (!room?.has(userId)) return;
    room.delete(userId);
    if (room.size === 0) voice.delete(channelId);
    emitVoice(channelId);
  }

  function leaveAllVoice(userId, onlyServerId = null) {
    for (const channelId of [...voice.keys()]) {
      const room = voice.get(channelId);
      if (!room?.has(userId)) continue;
      if (onlyServerId) {
        const channel = db.prepare('SELECT server_id FROM channels WHERE id = ?').get(channelId);
        if (!channel || channel.server_id !== onlyServerId) continue;
      }
      leaveVoice(channelId, userId);
    }
  }

  function detachSocketFromServer(userId, serverId) {
    for (const ws of byUser.get(userId) || []) {
      ws.watching.delete(serverId);
      watchers.get(serverId)?.delete(ws);
      for (const channelId of [...ws.subscriptions]) {
        const channel = db.prepare('SELECT server_id FROM channels WHERE id = ?').get(channelId);
        if (channel?.server_id === serverId) {
          ws.subscriptions.delete(channelId);
          subs.get(channelId)?.delete(ws);
        }
      }
    }
  }

  function removeFromServer(serverId, userId, reason) {
    leaveAllVoice(userId, serverId);
    detachSocketFromServer(userId, serverId);
    sendToUser(userId, { type: 'removed', serverId, reason });
  }

  function forgetServer(serverId, channelIds, memberIds) {
    for (const channelId of channelIds) {
      voice.delete(channelId);
      subs.delete(channelId);
    }
    watchers.delete(serverId);
    const idSet = new Set(channelIds);
    for (const userId of memberIds) {
      for (const ws of byUser.get(userId) || []) {
        ws.watching.delete(serverId);
        for (const channelId of [...ws.subscriptions]) {
          if (idSet.has(channelId)) ws.subscriptions.delete(channelId);
        }
      }
      sendToUser(userId, { type: 'removed', serverId, reason: 'deleted' });
    }
  }

  function shutdownVoiceChannel(channelId) {
    const room = voice.get(channelId);
    if (!room) {
      emitVoice(channelId);
      return;
    }
    const userIds = [...room.keys()];
    voice.delete(channelId);
    const channel = db.prepare('SELECT server_id FROM channels WHERE id = ?').get(channelId);
    const payload = { type: 'voice:state', serverId: channel?.server_id, channelId, participants: [] };
    for (const userId of userIds) sendToUser(userId, payload);
    if (channel) {
      for (const ws of watchers.get(channel.server_id) || []) safeSend(ws, payload);
    }
  }

  function refreshVoiceInServer(serverId) {
    const channels = db.prepare(`SELECT id FROM channels WHERE server_id = ? AND type = 'voice'`).all(serverId);
    for (const channel of channels) {
      if (voice.has(channel.id)) emitVoice(channel.id);
    }
  }

  function serverVoiceSnapshot(serverId) {
    const channels = db.prepare(`SELECT id FROM channels WHERE server_id = ? AND type = 'voice'`).all(serverId);
    return channels.map((channel) => ({
      channelId: channel.id,
      participants: voiceSnapshot(channel.id),
    }));
  }

  function addSocket(userId, ws) {
    let set = byUser.get(userId);
    if (!set) {
      set = new Set();
      byUser.set(userId, set);
    }
    set.add(ws);
    sockets.add(ws);
  }

  function removeSocket(ws) {
    sockets.delete(ws);
    if (!ws.user) return;
    const set = byUser.get(ws.user.id);
    set?.delete(ws);
    if (set && set.size === 0) {
      byUser.delete(ws.user.id);
      leaveAllVoice(ws.user.id);
      broadcastPresence(ws.user);
    }
    for (const channelId of ws.subscriptions) subs.get(channelId)?.delete(ws);
    for (const serverId of ws.watching) watchers.get(serverId)?.delete(ws);
  }

  function reply(ws, payload) {
    safeSend(ws, payload);
  }

  function handle(ws, msg) {
    const user = ws.user;
    if (msg.type === 'subscribe') {
      const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(msg.channelId);
      if (!channel) return reply(ws, { type: 'error', error: 'Channel not found.' });
      const access = loadAccess(db, channel.server_id, user.id);
      try {
        requireMember(access);
      } catch (error) {
        return reply(ws, { type: 'error', error: error.message, code: error.code });
      }
      let set = subs.get(channel.id);
      if (!set) {
        set = new Set();
        subs.set(channel.id, set);
      }
      set.add(ws);
      ws.subscriptions.add(channel.id);
      return;
    }
    if (msg.type === 'unsubscribe') {
      ws.subscriptions.delete(msg.channelId);
      subs.get(msg.channelId)?.delete(ws);
      return;
    }
    if (msg.type === 'typing') {
      const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(msg.channelId);
      if (!channel || channel.type !== 'text') return;
      const access = loadAccess(db, channel.server_id, user.id);
      if (!access?.isMember || access.isBanned || !access.server.text_enabled) return;
      if (!rateLimit(user.id, `typing:${channel.id}`, 1, 2000)) return;
      const payload = { type: 'typing', channelId: channel.id, userId: user.id, displayName: user.display_name };
      for (const client of subs.get(channel.id) || []) {
        if (client !== ws) safeSend(client, payload);
      }
      return;
    }
    if (msg.type === 'message:send') {
      try {
        const clientId = typeof msg.clientId === 'string' ? msg.clientId.slice(0, 40) : null;
        const result = createMessage(db, user, msg.channelId, msg.content, clientId);
        const payload = { type: 'message:new', serverId: result.serverId, message: result.message };
        for (const client of subs.get(result.channelId) || []) safeSend(client, payload);
        if (![...subs.get(result.channelId) || []].some((client) => client === ws)) reply(ws, payload);
      } catch (error) {
        reply(ws, {
          type: 'message:error',
          clientId: msg.clientId || null,
          error: error.status && error.status < 500 ? error.message : 'Could not send that message.',
        });
      }
      return;
    }
    if (msg.type === 'voice:watch') {
      const access = loadAccess(db, msg.serverId, user.id);
      try {
        requireMember(access);
      } catch (error) {
        return reply(ws, { type: 'voice:error', error: error.message });
      }
      let set = watchers.get(msg.serverId);
      if (!set) {
        set = new Set();
        watchers.set(msg.serverId, set);
      }
      set.add(ws);
      ws.watching.add(msg.serverId);
      reply(ws, { type: 'voice:snapshot', serverId: msg.serverId, channels: serverVoiceSnapshot(msg.serverId) });
      return;
    }
    if (msg.type === 'voice:unwatch') {
      ws.watching.delete(msg.serverId);
      watchers.get(msg.serverId)?.delete(ws);
      return;
    }
    if (msg.type === 'voice:join') {
      const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(msg.channelId);
      if (!channel || channel.type !== 'voice') return reply(ws, { type: 'voice:error', error: 'Voice channel not found.' });
      const access = loadAccess(db, channel.server_id, user.id);
      try {
        requireMember(access);
      } catch (error) {
        return reply(ws, { type: 'voice:error', error: error.message, code: error.code });
      }
      if (!access.server.voice_enabled) {
        return reply(ws, { type: 'voice:error', error: 'Voice is turned off on this server.', code: 'feature_off' });
      }
      leaveAllVoice(user.id);
      const serverMuted = Boolean(db.prepare('SELECT 1 FROM voice_mutes WHERE server_id = ? AND user_id = ?').get(channel.server_id, user.id));
      const listenOnly = Boolean(msg.listenOnly) || serverMuted;
      const selfMuted = serverMuted || Boolean(msg.selfMuted) || listenOnly;
      let room = voice.get(channel.id);
      if (!room) {
        room = new Map();
        voice.set(channel.id, room);
      }
      room.set(user.id, { selfMuted, listenOnly: Boolean(msg.listenOnly) });
      emitVoice(channel.id);
      return;
    }
    if (msg.type === 'voice:leave') {
      leaveVoice(msg.channelId, user.id);
      return;
    }
    if (msg.type === 'voice:self-mute') {
      const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(msg.channelId);
      const room = voice.get(msg.channelId);
      const info = room?.get(user.id);
      if (!channel || !info) return;
      const serverMuted = Boolean(db.prepare('SELECT 1 FROM voice_mutes WHERE server_id = ? AND user_id = ?').get(channel.server_id, user.id));
      if (serverMuted && !msg.muted) {
        info.selfMuted = true;
        emitVoice(channel.id);
        return reply(ws, { type: 'voice:error', error: 'A moderator muted you on this server.' });
      }
      info.selfMuted = Boolean(msg.muted);
      emitVoice(channel.id);
      return;
    }
    if (msg.type === 'voice:signal') {
      const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(msg.channelId);
      if (!channel || channel.type !== 'voice') return;
      const room = voice.get(channel.id);
      if (!room?.has(user.id) || !room.has(msg.targetUserId)) {
        return reply(ws, { type: 'voice:error', error: 'That person is not in this voice channel.' });
      }
      if (msg.targetUserId === user.id) return;
      if (!signalIsValid(msg.signal)) return reply(ws, { type: 'voice:error', error: 'Ignored an invalid voice signal.' });
      const access = loadAccess(db, channel.server_id, user.id);
      if (!access?.isMember || access.isBanned || !access.server.voice_enabled) return;
      sendToUser(msg.targetUserId, {
        type: 'voice:signal',
        serverId: channel.server_id,
        channelId: channel.id,
        fromUserId: user.id,
        signal: msg.signal,
      });
    }
  }

  wss.on('connection', (ws, req) => {
    let userId;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      userId = verifyToken(url.searchParams.get('token') || '');
    } catch {
      ws.close(4001, 'unauthorized');
      return;
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) {
      ws.close(4001, 'unauthorized');
      return;
    }
    ws.user = user;
    ws.subscriptions = new Set();
    ws.watching = new Set();
    addSocket(user.id, ws);
    safeSend(ws, { type: 'ready' });
    safeSend(ws, { type: 'presence:snapshot', statuses: presenceSnapshot() });
    broadcastPresence(user);

    ws.on('message', (buf) => {
      let msg;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      try {
        handle(ws, msg);
      } catch (error) {
        safeSend(ws, { type: 'error', error: 'Could not handle that.' });
        console.error(error);
      }
    });
    ws.on('close', () => removeSocket(ws));
    ws.on('error', () => removeSocket(ws));
  });

  return {
    sendToUser,
    sendAll,
    isOnline,
    visibleStatus,
    broadcastPresence,
    broadcastProfile,
    broadcastServer,
    removeFromServer,
    forgetServer,
    shutdownVoiceChannel,
    refreshVoiceInServer,
  };
}
