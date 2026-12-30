import crypto from 'node:crypto';
import { loadAccess, requireMember } from './permissions.js';
import { cleanMessage, httpError } from './validate.js';

const buckets = new Map();

export function rateLimit(userId, key, limit, windowMs) {
  const now = Date.now();
  const id = `${userId}:${key}`;
  const recent = (buckets.get(id) || []).filter((stamp) => now - stamp < windowMs);
  if (recent.length >= limit) return false;
  recent.push(now);
  buckets.set(id, recent);
  return true;
}

export function presentMessage(row) {
  return {
    id: row.id,
    channelId: row.channel_id,
    userId: row.user_id,
    displayName: row.display_name,
    roleColor: row.role_color || null,
    content: row.content,
    createdAt: row.created_at,
    clientId: row.client_id || null,
  };
}

function messageSelect(serverId) {
  return `
    SELECT m.*, u.display_name,
      (
        SELECT r.color FROM member_roles mr
        JOIN roles r ON r.id = mr.role_id
        WHERE mr.server_id = ? AND mr.user_id = m.user_id
        ORDER BY r.position DESC, r.name ASC
        LIMIT 1
      ) AS role_color
    FROM messages m
    JOIN users u ON u.id = m.user_id
  `;
}

export function createMessage(db, user, channelId, rawContent, clientId) {
  const content = cleanMessage(rawContent);
  const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
  if (!channel || channel.type !== 'text') throw httpError(404, 'Text channel not found.', 'not_found');
  const access = loadAccess(db, channel.server_id, user.id);
  requireMember(access);
  if (!access.server.text_enabled) throw httpError(403, 'Text channels are turned off on this server.', 'feature_off');
  if (!rateLimit(user.id, 'message', 8, 10_000)) {
    throw httpError(429, 'You are sending messages too quickly.', 'rate');
  }
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare('INSERT INTO messages (id, channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id,
    channel.id,
    user.id,
    content,
    createdAt,
  );
  const row = db.prepare(`${messageSelect(channel.server_id)} WHERE m.id = ?`).get(channel.server_id, id);
  return {
    message: { ...presentMessage(row), clientId: clientId || null },
    serverId: channel.server_id,
    channelId: channel.id,
  };
}

export function listMessages(db, user, channelId, before, limitValue) {
  const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
  if (!channel || channel.type !== 'text') throw httpError(404, 'Text channel not found.', 'not_found');
  const access = loadAccess(db, channel.server_id, user.id);
  requireMember(access);
  const limit = Math.min(100, Math.max(1, Number(limitValue) || 50));
  const params = [channel.server_id];
  let where = 'WHERE m.channel_id = ?';
  params.push(channel.id);
  if (before) {
    const cursor = String(before);
    if (Number.isNaN(Date.parse(cursor))) throw httpError(400, 'Invalid cursor.');
    where += ' AND m.created_at < ?';
    params.push(cursor);
  }
  const rows = db.prepare(`
    ${messageSelect(channel.server_id)}
    ${where}
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ?
  `).all(...params, limit + 1);
  const hasMore = rows.length > limit;
  const messages = rows.slice(0, limit).reverse().map(presentMessage);
  return { messages, hasMore };
}
