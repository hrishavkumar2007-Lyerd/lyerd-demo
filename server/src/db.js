import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hashPasswordSync } from './auth.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'idle', 'dnd', 'invisible')),
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS verification_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  artist_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '',
  statement TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewer_note TEXT,
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS artists (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  bio TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '',
  accent TEXT NOT NULL,
  server_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS servers (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('artist', 'community')),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  artist_id TEXT REFERENCES artists(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  accent TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  songs_enabled INTEGER NOT NULL DEFAULT 0 CHECK (songs_enabled IN (0, 1)),
  text_enabled INTEGER NOT NULL DEFAULT 1 CHECK (text_enabled IN (0, 1)),
  voice_enabled INTEGER NOT NULL DEFAULT 1 CHECK (voice_enabled IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id),
  FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS bans (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  banned_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id),
  FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  position INTEGER NOT NULL,
  can_mute INTEGER NOT NULL DEFAULT 0 CHECK (can_mute IN (0, 1)),
  can_kick INTEGER NOT NULL DEFAULT 0 CHECK (can_kick IN (0, 1)),
  can_ban INTEGER NOT NULL DEFAULT 0 CHECK (can_ban IN (0, 1)),
  can_manage_channels INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_channels IN (0, 1)),
  can_manage_features INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_features IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (server_id, name)
);

CREATE TABLE IF NOT EXISTS member_roles (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id, role_id),
  FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
  FOREIGN KEY (server_id, user_id) REFERENCES memberships(server_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('text', 'voice')),
  position INTEGER NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (server_id, name)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS songs (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  credit TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('youtube', 'spotify', 'upload')),
  url TEXT NOT NULL,
  embed_url TEXT,
  file_path TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_mutes (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  muted_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id),
  FOREIGN KEY (server_id, user_id) REFERENCES memberships(server_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_verification_user ON verification_requests(user_id, created_at);
`;

function inviteCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (const byte of bytes) code += alphabet[byte % alphabet.length];
  return code;
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  }
}

function seed(db) {
  const now = new Date();
  const at = (minutesAgo) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const passwordHash = hashPasswordSync('orchard-demo');

  const users = [
    ['user_admin', 'admin@orchard.app', 'Orchard Admin', 'admin'],
    ['user_mina', 'mina@orchard.app', 'Mina Sol', 'user'],
    ['user_lanterns', 'lanterns@orchard.app', 'The Blue Lanterns', 'user'],
    ['user_juniper', 'juniper@orchard.app', 'Juniper Reel', 'user'],
    ['user_avery', 'avery@orchard.app', 'Avery Cole', 'user'],
    ['user_casey', 'banned@orchard.app', 'Casey Dunn', 'user'],
    ['user_lark', 'pending@orchard.app', 'Lark North', 'user'],
  ];

  const insertUser = db.prepare(`
    INSERT INTO users (id, email, password_hash, display_name, status, role, created_at)
    VALUES (?, ?, ?, ?, 'online', ?, ?)
  `);
  for (const [id, email, name, role] of users) insertUser.run(id, email, passwordHash, name, role, at(600));

  db.prepare(`
    INSERT INTO verification_requests
      (id, user_id, artist_name, bio, links, statement, status, reviewer_note, created_at, reviewed_at)
    VALUES (?, ?, ?, ?, '', ?, 'pending', NULL, ?, NULL)
  `).run(
    'ver_lark',
    'user_lark',
    'Lark North',
    'Folk songs from the ridge road.',
    'I perform as Lark North and can confirm this account from the address on my website.',
    at(90),
  );

  const artists = [
    ['artist_mina', 'user_mina', 'Mina Sol', 'mina-sol', 'Songs for kitchen lights and last trains. Say hello in #general.', '', '#1f8a4c', 'server_mina'],
    ['artist_lanterns', 'user_lanterns', 'The Blue Lanterns', 'the-blue-lanterns', 'Harbor-district four-piece. Set lists, ride shares, and the long version of the bridge.', '', '#2f6fed', 'server_lanterns'],
    ['artist_juniper', 'user_juniper', 'Juniper Reel', 'juniper-reel', 'Fiddle tunes, slow dances, and the occasional storm story.', '', '#0f766e', 'server_juniper'],
  ];
  const insertArtist = db.prepare(`
    INSERT INTO artists (id, user_id, name, slug, bio, links, accent, server_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `);
  for (const artist of artists) insertArtist.run(...artist.slice(0, 7), at(500));

  const servers = [
    ['server_mina', 'artist', 'user_mina', 'artist_mina', 'Mina Sol', 'mina-sol', 'Night-window songs and the room that listens with you.', '#1f8a4c', 'minasol', 1],
    ['server_lanterns', 'artist', 'user_lanterns', 'artist_lanterns', 'The Blue Lanterns', 'the-blue-lanterns', 'A harbor room for new songs and old bridges.', '#2f6fed', 'lanterns', 1],
    ['server_juniper', 'artist', 'user_juniper', 'artist_juniper', 'Juniper Reel', 'juniper-reel', 'Kitchen sets, fiddle tunes, and storm stories.', '#0f766e', 'juniper', 1],
  ];
  const insertServer = db.prepare(`
    INSERT INTO servers (
      id, kind, owner_user_id, artist_id, name, slug, description, accent, invite_code,
      songs_enabled, text_enabled, voice_enabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)
  `);
  for (const server of servers) insertServer.run(...server, at(500));

  const linkArtist = db.prepare('UPDATE artists SET server_id = ? WHERE id = ?');
  linkArtist.run('server_mina', 'artist_mina');
  linkArtist.run('server_lanterns', 'artist_lanterns');
  linkArtist.run('server_juniper', 'artist_juniper');

  const insertMember = db.prepare('INSERT INTO memberships (server_id, user_id, joined_at) VALUES (?, ?, ?)');
  const memberships = [
    ['server_mina', 'user_mina'],
    ['server_mina', 'user_avery'],
    ['server_lanterns', 'user_lanterns'],
    ['server_lanterns', 'user_avery'],
    ['server_lanterns', 'user_lark'],
    ['server_juniper', 'user_juniper'],
    ['server_juniper', 'user_avery'],
  ];
  for (const [serverId, userId] of memberships) insertMember.run(serverId, userId, at(400));

  db.prepare(`
    INSERT INTO bans (server_id, user_id, banned_by, reason, created_at)
    VALUES ('server_mina', 'user_casey', 'user_mina', 'Spam in the listening room.', ?)
  `).run(at(120));

  db.prepare(`
    INSERT INTO roles (
      id, server_id, name, color, position, can_mute, can_kick, can_ban, can_manage_channels, can_manage_features, created_at
    ) VALUES ('role_mina_floor', 'server_mina', 'Floor', '#2f6fed', 1, 1, 1, 0, 1, 0, ?)
  `).run(at(300));
  db.prepare(`
    INSERT INTO member_roles (server_id, user_id, role_id)
    VALUES ('server_mina', 'user_avery', 'role_mina_floor')
  `).run();

  const insertChannel = db.prepare(`
    INSERT INTO channels (id, server_id, name, type, position, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const channels = [
    ['chan_mina_general', 'server_mina', 'general', 'text', 1, 'user_mina'],
    ['chan_mina_setlist', 'server_mina', 'setlist', 'text', 2, 'user_mina'],
    ['chan_mina_tour', 'server_mina', 'tour-talk', 'text', 3, 'user_mina'],
    ['chan_mina_listen', 'server_mina', 'Listening Room', 'voice', 1, 'user_mina'],
    ['chan_mina_after', 'server_mina', 'Aftershow', 'voice', 2, 'user_mina'],
    ['chan_lanterns_general', 'server_lanterns', 'general', 'text', 1, 'user_lanterns'],
    ['chan_lanterns_practice', 'server_lanterns', 'Practice Room', 'voice', 1, 'user_lanterns'],
    ['chan_juniper_general', 'server_juniper', 'general', 'text', 1, 'user_juniper'],
    ['chan_juniper_kitchen', 'server_juniper', 'Kitchen Set', 'voice', 1, 'user_juniper'],
  ];
  for (const channel of channels) insertChannel.run(...channel, at(280));

  const insertMessage = db.prepare('INSERT INTO messages (id, channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?)');
  insertMessage.run('msg_mina_1', 'chan_mina_general', 'user_mina', 'The listening room is open. Be kind, and keep set-list spoilers in #tour-talk.', at(40));
  insertMessage.run('msg_avery_1', 'chan_mina_general', 'user_avery', 'Front row is loud tonight. Saving a seat.', at(28));
  insertMessage.run('msg_mina_2', 'chan_mina_general', 'user_mina', 'Night Owl is pinned in Songs if you want something while we wait. Credit stays on the track — it is not one of mine.', at(12));
  insertMessage.run('msg_lanterns_1', 'chan_lanterns_general', 'user_lanterns', 'Practice Room is unlocked. If you are coming from the harbor show, tell us which bridge you want longer.', at(50));
  insertMessage.run('msg_juniper_1', 'chan_juniper_general', 'user_juniper', 'Kitchen Set opens after supper. Bring a tune or just listen.', at(55));

  db.prepare(`
    INSERT INTO songs (id, server_id, title, credit, source, url, embed_url, file_path, created_by, created_at)
    VALUES (?, 'server_mina', 'Night Owl', ?, 'youtube', ?, ?, NULL, 'user_mina', ?)
  `).run(
    'song_night_owl',
    'Broke For Free — CC BY. Demo embed in the listening room, not a Mina Sol recording. https://freemusicarchive.org/music/Broke_For_Free/Directionless_EP/Broke_For_Free_-_Directionless_EP_-_01_Night_Owl',
    'https://www.youtube.com/watch?v=9oKl99PEbHw',
    'https://www.youtube-nocookie.com/embed/9oKl99PEbHw',
    at(20),
  );
}

export function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.prepare('PRAGMA journal_mode = WAL').get();
  db.prepare('PRAGMA foreign_keys = ON').get();
  db.prepare('PRAGMA busy_timeout = 5000').get();
  db.exec(SCHEMA);
  const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (count === 0) tx(db, () => seed(db));
  return db;
}

export { inviteCode };
