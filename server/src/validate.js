export function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

export function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
    throw httpError(400, 'Enter a valid email.');
  }
  return email;
}

export function cleanPassword(value) {
  const password = String(value ?? '');
  if (password.length < 8 || password.length > 72) {
    throw httpError(400, 'Password must be 8–72 characters.');
  }
  return password;
}

export function cleanDisplayName(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 32) {
    throw httpError(400, 'Display name must be 2–32 characters.');
  }
  return name;
}

export function cleanStatus(value) {
  const status = String(value || '');
  if (!['online', 'idle', 'dnd', 'invisible'].includes(status)) {
    throw httpError(400, 'Choose Online, Idle, Do not disturb, or Invisible.');
  }
  return status;
}

export function cleanServerName(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 60) {
    throw httpError(400, 'Server name must be 2–60 characters.');
  }
  return name;
}

export function cleanDescription(value, max = 280) {
  const text = String(value || '').replace(/\r\n/g, '\n').trim();
  if (text.length > max) throw httpError(400, `Keep that under ${max} characters.`);
  return text;
}

export function cleanChannelName(value, type = 'text') {
  if (type === 'voice') {
    const name = String(value || '').replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 32) throw httpError(400, 'Voice channel names must be 2–32 characters.');
    if (!/^[\p{L}\p{N} '&.,-]+$/u.test(name)) {
      throw httpError(400, 'Use letters, numbers, spaces, or hyphens for voice channels.');
    }
    return name;
  }
  const name = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  if (name.length < 2) throw httpError(400, 'Channel names need at least 2 letters or numbers.');
  return name;
}

export function cleanChannelType(value) {
  if (value !== 'text' && value !== 'voice') throw httpError(400, 'Channel type must be text or voice.');
  return value;
}

export function cleanMessage(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) throw httpError(400, 'Message is empty.');
  if (text.length > 2000) throw httpError(400, 'Messages can be at most 2000 characters.');
  return text;
}

export function cleanRoleName(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 30) throw httpError(400, 'Role name must be 2–30 characters.');
  return name;
}

export function cleanColor(value) {
  const color = String(value || '').trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw httpError(400, 'Pick a hex color like #2f6fed.');
  return color.toLowerCase();
}

export function cleanBool(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

export function slugify(value) {
  const slug = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return slug || 'community';
}

export function cleanInvite(value) {
  const code = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9]{6,16}$/.test(code)) throw httpError(400, 'That invite code does not look right.');
  return code;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]+$/;
const SPOTIFY_KINDS = new Set(['track', 'album', 'playlist', 'episode']);

export function parseEmbed(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    throw httpError(400, 'Paste a YouTube or Spotify link.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw httpError(400, 'Paste a YouTube or Spotify link.');
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    if (!VIDEO_ID.test(id || '')) throw httpError(400, 'That YouTube link is missing a video id.');
    return {
      source: 'youtube',
      url: `https://www.youtube.com/watch?v=${id}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    };
  }
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
    let id = url.searchParams.get('v');
    const parts = url.pathname.split('/').filter(Boolean);
    if (!id && (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live')) id = parts[1];
    if (!VIDEO_ID.test(id || '')) throw httpError(400, 'That YouTube link is missing a video id.');
    return {
      source: 'youtube',
      url: `https://www.youtube.com/watch?v=${id}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    };
  }
  if (host === 'open.spotify.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    const index = parts.findIndex((part) => SPOTIFY_KINDS.has(part));
    const kind = parts[index];
    const id = (parts[index + 1] || '').split('?')[0];
    if (!kind || !SPOTIFY_ID.test(id)) throw httpError(400, 'Paste a Spotify track, album, playlist, or episode link.');
    return {
      source: 'spotify',
      url: `https://open.spotify.com/${kind}/${id}`,
      embedUrl: `https://open.spotify.com/embed/${kind}/${id}`,
    };
  }
  throw httpError(400, 'Only official YouTube or Spotify links can be added.');
}

export function isSafeEmbed(url) {
  return typeof url === 'string' && (
    url.startsWith('https://www.youtube-nocookie.com/embed/')
    || url.startsWith('https://open.spotify.com/embed/')
  );
}
