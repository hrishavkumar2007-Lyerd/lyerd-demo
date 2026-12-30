import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { httpError } from './validate.js';

function secret() {
  return process.env.JWT_SECRET || 'orchard-dev-secret-change-me';
}

export function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

export function hashPasswordSync(password) {
  return bcrypt.hashSync(password, 10);
}

export function checkPassword(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

export function signToken(user) {
  return jwt.sign({ sub: user.id }, secret(), { expiresIn: '7d' });
}

export function publicUser(row, extras = {}) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    role: row.role,
    createdAt: row.created_at,
    ...extras,
  };
}

export function authMiddleware(db) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return next(httpError(401, 'Log in first.', 'unauthorized'));
    try {
      const payload = jwt.verify(token, secret());
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
      if (!user) return next(httpError(401, 'Log in first.', 'unauthorized'));
      req.user = user;
      return next();
    } catch {
      return next(httpError(401, 'Your session expired. Log in again.', 'unauthorized'));
    }
  };
}

export function verifyToken(token) {
  const payload = jwt.verify(token, secret());
  return payload.sub;
}

export function requireAdmin(user) {
  if (!user || user.role !== 'admin') throw httpError(403, 'Only an Orchard admin can do that.', 'admin');
}
