// Team login: each member has their own password.
//
// Logins live in team-logins.json (git-ignored, never committed) or, on Vercel,
// in the TEAM_LOGINS environment variable (same JSON). Manage them with:
//   node manage-users.js add <email> "<Full Name>"
//
// Passwords are stored only as scrypt hashes. A signed, HttpOnly cookie keeps
// the member logged in for SESSION_DAYS.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LOGINS_FILE = path.join(__dirname, 'team-logins.json');
const COOKIE_NAME = 'ipt_session';
const SESSION_DAYS = 7;

// ---------- Password hashing ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

// Used when the email is unknown, so the response takes the same time either way.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function verifyPassword(password, stored) {
  const parts = String(stored || DUMMY_HASH).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const expected = Buffer.from(parts[2], 'hex');
  const actual = crypto.scryptSync(String(password), parts[1], expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

// ---------- Login store ----------
function readLoginsFile() {
  try {
    if (!fs.existsSync(LOGINS_FILE)) return { users: [] };
    const parsed = JSON.parse(fs.readFileSync(LOGINS_FILE, 'utf-8') || '{}');
    return { users: Array.isArray(parsed.users) ? parsed.users : [] };
  } catch (err) {
    console.error('Could not read team-logins.json:', err.message);
    return { users: [] };
  }
}

function writeLoginsFile(data) {
  fs.writeFileSync(LOGINS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function getLogins() {
  if (process.env.TEAM_LOGINS) {
    try {
      const parsed = JSON.parse(process.env.TEAM_LOGINS);
      return { users: Array.isArray(parsed.users) ? parsed.users : [] };
    } catch (err) {
      console.error('TEAM_LOGINS env var is not valid JSON:', err.message);
      return { users: [] };
    }
  }
  return readLoginsFile();
}

function findLogin(email) {
  const clean = String(email || '').trim().toLowerCase();
  return getLogins().users.find(u => (u.email || '').toLowerCase() === clean) || null;
}

// ---------- Signed session cookie ----------
function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // Fallback: derive from the password hashes, so it stays stable across restarts
  // and every session is invalidated when anyone's password changes.
  return crypto.createHash('sha256').update('instapay-track|' + JSON.stringify(getLogins())).digest('hex');
}

function sign(value) {
  return crypto.createHmac('sha256', sessionSecret()).update(value).digest('base64url');
}

function createSessionCookie(email) {
  const payload = Buffer.from(JSON.stringify({
    email: email.toLowerCase(),
    exp: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
  })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readSession(req) {
  const header = req.headers.cookie || '';
  const match = header.split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE_NAME + '='));
  if (!match) return null;
  const [payload, signature] = match.slice(COOKIE_NAME.length + 1).split('.');
  if (!payload || !signature) return null;

  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    if (!data.exp || data.exp < Date.now()) return null;
    const login = findLogin(data.email); // removed members lose access immediately
    return login ? { email: login.email.toLowerCase(), name: login.name || '' } : null;
  } catch {
    return null;
  }
}

function cookieOptions(req) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 24 * 60 * 60}${secure ? '; Secure' : ''}`;
}

function setSessionCookie(req, res, email) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${createSessionCookie(email)}; ${cookieOptions(req)}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// ---------- Simple brute-force protection ----------
const failedAttempts = new Map(); // key -> { count, until }
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;

function isLockedOut(key) {
  const entry = failedAttempts.get(key);
  return !!(entry && entry.count >= MAX_FAILS && entry.until > Date.now());
}

function recordFailure(key) {
  const entry = failedAttempts.get(key);
  if (!entry || entry.until < Date.now()) {
    failedAttempts.set(key, { count: 1, until: Date.now() + LOCK_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailures(key) {
  failedAttempts.delete(key);
}

// ---------- Route protection ----------
// Pages and APIs anyone may open without a team login (creator portal + login itself).
function isPublicPath(p) {
  return (
    p === '/login' || p === '/login.html' ||
    p === '/creator' || p === '/creator.html' ||
    p.startsWith('/api/creator/') ||
    p === '/api/auth/login' || p === '/api/auth/logout' ||
    p.startsWith('/uploads/') ||
    p === '/favicon.ico'
  );
}

function requireTeamLogin(req, res, next) {
  const user = readSession(req);
  if (user) {
    req.user = user;
    return next();
  }
  if (isPublicPath(req.path)) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ success: false, message: 'Login required.' });
  }
  return res.redirect('/login');
}

module.exports = {
  hashPassword,
  verifyPassword,
  readLoginsFile,
  writeLoginsFile,
  getLogins,
  findLogin,
  setSessionCookie,
  clearSessionCookie,
  isLockedOut,
  recordFailure,
  clearFailures,
  requireTeamLogin,
  LOGINS_FILE
};
