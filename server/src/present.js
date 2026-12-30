import { loadAccess, requireMember } from './permissions.js';

export function presentServer(row, { includeInvite = false } = {}) {
  return {
    id: row.id,
    kind: row.kind,
    ownerUserId: row.owner_user_id,
    artistId: row.artist_id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    accent: row.accent,
    inviteCode: includeInvite ? row.invite_code : undefined,
    features: {
      songs: row.songs_enabled === 1,
      text: row.text_enabled === 1,
      voice: row.voice_enabled === 1,
    },
    createdAt: row.created_at,
  };
}

export function presentChannel(row) {
  return {
    id: row.id,
    serverId: row.server_id,
    name: row.name,
    type: row.type,
    position: row.position,
    createdAt: row.created_at,
  };
}

export function presentRole(row) {
  return {
    id: row.id,
    serverId: row.server_id,
    name: row.name,
    color: row.color,
    position: row.position,
    canMute: row.can_mute === 1,
    canKick: row.can_kick === 1,
    canBan: row.can_ban === 1,
    canManageChannels: row.can_manage_channels === 1,
    canManageFeatures: row.can_manage_features === 1,
  };
}

export function presentSong(row) {
  return {
    id: row.id,
    serverId: row.server_id,
    title: row.title,
    credit: row.credit,
    source: row.source,
    url: row.url,
    embedUrl: row.embed_url,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function buildServerState(db, hub, serverId, viewer) {
  const access = loadAccess(db, serverId, viewer.id);
  requireMember(access);
  const channels = db.prepare(`
    SELECT * FROM channels WHERE server_id = ?
    ORDER BY CASE type WHEN 'text' THEN 0 ELSE 1 END, position, name
  `).all(serverId).map(presentChannel);
  const roleRows = db.prepare('SELECT * FROM roles WHERE server_id = ? ORDER BY position DESC, name').all(serverId);
  const roles = roleRows.map(presentRole);
  const memberRows = db.prepare(`
    SELECT u.*, m.joined_at
    FROM memberships m
    JOIN users u ON u.id = m.user_id
    WHERE m.server_id = ?
  `).all(serverId);
  const rolesByUser = new Map();
  const assigned = db.prepare(`
    SELECT mr.user_id, r.*
    FROM member_roles mr
    JOIN roles r ON r.id = mr.role_id
    WHERE mr.server_id = ?
    ORDER BY r.position DESC, r.name
  `).all(serverId);
  for (const row of assigned) {
    const list = rolesByUser.get(row.user_id) || [];
    list.push(presentRole(row));
    rolesByUser.set(row.user_id, list);
  }
  const muted = new Set(
    db.prepare('SELECT user_id FROM voice_mutes WHERE server_id = ?').all(serverId).map((row) => row.user_id),
  );
  const members = memberRows.map((row) => ({
    userId: row.id,
    displayName: row.display_name,
    status: row.id === viewer.id ? row.status : hub.visibleStatus(row),
    isOwner: row.id === access.server.owner_user_id,
    serverMuted: muted.has(row.id),
    joinedAt: row.joined_at,
    roles: rolesByUser.get(row.id) || [],
  }));
  const rank = { online: 0, idle: 1, dnd: 2, invisible: 3, offline: 4 };
  members.sort((a, b) => (rank[a.status] ?? 5) - (rank[b.status] ?? 5) || a.displayName.localeCompare(b.displayName));
  const canSeeLibrary = access.server.songs_enabled === 1 || access.perms.canManageFeatures;
  const songs = canSeeLibrary
    ? db.prepare('SELECT * FROM songs WHERE server_id = ? ORDER BY created_at DESC').all(serverId).map(presentSong)
    : [];
  return {
    server: presentServer(access.server, { includeInvite: true }),
    channels,
    roles,
    members,
    songs,
    viewer: {
      isOwner: access.isOwner,
      ...access.perms,
    },
  };
}
