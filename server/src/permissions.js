import { httpError } from './validate.js';

export function loadAccess(db, serverId, userId) {
  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  if (!server) return null;
  const ban = db.prepare('SELECT 1 AS banned FROM bans WHERE server_id = ? AND user_id = ?').get(serverId, userId);
  const member = db.prepare('SELECT 1 AS member FROM memberships WHERE server_id = ? AND user_id = ?').get(serverId, userId);
  const isOwner = server.owner_user_id === userId;
  const roles = db.prepare(`
    SELECT r.* FROM roles r
    JOIN member_roles mr ON mr.role_id = r.id
    WHERE mr.server_id = ? AND mr.user_id = ?
  `).all(serverId, userId);
  const flag = (key) => isOwner || roles.some((role) => role[key] === 1);
  return {
    server,
    userId,
    isOwner,
    isMember: Boolean(member) || isOwner,
    isBanned: Boolean(ban),
    roles,
    perms: {
      canMute: flag('can_mute'),
      canKick: flag('can_kick'),
      canBan: flag('can_ban'),
      canManageChannels: flag('can_manage_channels'),
      canManageFeatures: flag('can_manage_features'),
      canManageRoles: isOwner,
    },
  };
}

export function requireMember(access) {
  if (!access) throw httpError(404, 'Server not found.', 'not_found');
  if (access.isBanned) throw httpError(403, 'You are banned from this server.', 'banned');
  if (!access.isMember) throw httpError(403, 'Join this server first.', 'not_member');
}

export function requireOwner(access) {
  requireMember(access);
  if (!access.isOwner) throw httpError(403, 'Only the server owner can do that.', 'owner');
}

export function requirePerm(access, perm) {
  requireMember(access);
  if (!access.perms[perm]) throw httpError(403, 'You do not have permission to do that.', 'forbidden');
}

export function assertCanModerate(access, targetUserId) {
  requireMember(access);
  if (!targetUserId || typeof targetUserId !== 'string') {
    throw httpError(400, 'Choose a member.');
  }
  if (targetUserId === access.userId) {
    throw httpError(403, 'You cannot use this action on yourself.', 'forbidden');
  }
  if (targetUserId === access.server.owner_user_id) {
    throw httpError(403, 'You cannot use this action on the server owner.', 'forbidden');
  }
}

export function targetIsMember(db, serverId, userId) {
  return Boolean(db.prepare('SELECT 1 FROM memberships WHERE server_id = ? AND user_id = ?').get(serverId, userId));
}
