import crypto from 'node:crypto';
import { config } from './config.js';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

/** 3.13: "Passwords should be stored using a recognised password hashing algorithm." */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.N * SCRYPT.r * 2
  });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('hex'), key.toString('hex')].join('$');
}

export function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltHex, hashHex] = parts;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length === 0 || salt.length === 0) return false;
  let actual;
  try {
    actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: 128 * Number(N) * Number(r) * 2
    });
  } catch {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

export function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function nowIso() { return new Date().toISOString(); }

/** Creates a server-side session row and returns the cookie token (4.3.1). */
export function createSession(db, userId) {
  const token = newToken();
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = nowIso();
  const expires = new Date(Date.now() + config.sessionTtlMs).toISOString();
  db.prepare(`INSERT INTO sessions (session_id, user_id, created_at, expires_at, last_seen_at)
              VALUES (?, ?, ?, ?, ?)`).run(tokenHash, userId, now, expires, now);
  return { token, expires };
}

export function destroySession(db, token) {
  if (!token) return false;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(tokenHash).changes > 0;
}

/**
 * Resolves a cookie token to the signed-in principal. Never trusts a role sent by the
 * browser - the role always comes from the users row (3.13 "Role and data authorisation
 * should be enforced on the server").
 */
export function resolveSession(db, token) {
  if (!token) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const row = db.prepare(`
    SELECT s.session_id, s.expires_at, u.user_id, u.username, u.full_name, u.role, u.status
    FROM sessions s JOIN users u ON u.user_id = s.user_id
    WHERE s.session_id = ?`).get(tokenHash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    destroySession(db, token);
    return null;
  }
  // 4.3.1: "Inactive accounts should not have access to secure areas."
  if (row.status !== 'active') {
    destroySession(db, token);
    return null;
  }
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE session_id = ?').run(nowIso(), tokenHash);
  const principal = {
    userId: row.user_id,
    username: row.username,
    fullName: row.full_name,
    role: row.role,
    studentId: null
  };
  if (row.role === 'student') {
    const st = db.prepare('SELECT student_id FROM students WHERE user_id = ?').get(row.user_id);
    principal.studentId = st ? st.student_id : null;
  }
  return principal;
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const k = part.slice(0, eq).trim();
    if (k === config.cookieName) out[k] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

export function sessionCookieToken(req) {
  return parseCookies(req.headers.cookie)[config.cookieName] ?? null;
}

export function cookieHeader(token, expiresIso, { clear = false } = {}) {
  const parts = [
    `${config.cookieName}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',                       // 3.13: session cookies secured
    `Max-Age=${clear ? 0 : Math.max(0, Math.floor((new Date(expiresIso).getTime() - Date.now()) / 1000))}`,
    ...(config.secureCookies ? ['Secure'] : [])
  ];
  return parts.join('; ');
}
