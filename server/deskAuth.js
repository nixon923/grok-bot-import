// Desk login roles. Owner = ADMIN_PASSWORD (full desk). Support = support password
// (hashed in settings, or env SUPPORT_PASSWORD) — customer-support routes only.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { getSetting, setSetting } from './db.js';
import { keysMatch } from './crypto.js';

const HASH_KEY = 'support_password_hash';
export const SUPPORT_MIN_LENGTH = 8;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex || !password) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const got = scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function supportPasswordSet(db) {
  return Boolean(getSetting(db, HASH_KEY) || (process.env.SUPPORT_PASSWORD || '').trim());
}

/** Empty string clears the stored password. Returns whether one is now set. */
export function setSupportPassword(db, password) {
  const value = typeof password === 'string' ? password : '';
  if (!value) {
    setSetting(db, HASH_KEY, '');
    return supportPasswordSet(db);
  }
  if (value.length < SUPPORT_MIN_LENGTH) throw new Error(`Password must be at least ${SUPPORT_MIN_LENGTH} characters.`);
  const admin = (process.env.ADMIN_PASSWORD || '').trim();
  if (admin && keysMatch(value, admin)) throw new Error('Use a different password from the admin password.');
  setSetting(db, HASH_KEY, hashPassword(value));
  return true;
}

function matchesSupport(db, got) {
  if (!got) return false;
  const stored = getSetting(db, HASH_KEY);
  if (stored) return verifyPassword(got, stored);
  const env = (process.env.SUPPORT_PASSWORD || '').trim();
  return Boolean(env) && keysMatch(got, env);
}

// Paths under /cs/ the support role may NOT use (desk config, Gmail connect, undo).
const OWNER_ONLY = [
  ['PUT', /^\/cs\/stores\/[^/]+$/],
  ['POST', /^\/cs\/stores$/],
  ['POST', /^\/cs\/stores\/[^/]+\/pick-name$/],
  ['PUT', /^\/cs\/desk\/settings$/],
  ['POST', /^\/cs\/playbook(\/|$)/],
  ['POST', /^\/cs\/changes\/[^/]+\/undo$/],
  ['*', /^\/cs\/gmail(\/|$)/],
  // Who is a manager, and the shared snippets, are the owner's call.
  ['POST', /^\/cs\/agents(\/|$)/],
  ['PUT', /^\/cs\/agents(\/|$)/],
  ['DELETE', /^\/cs\/agents(\/|$)/],
  ['POST', /^\/cs\/macros(\/|$)/],
  ['PUT', /^\/cs\/macros(\/|$)/],
  ['DELETE', /^\/cs\/macros(\/|$)/],
  // Store refund totals and product cost are the owner's numbers.
  ['GET', /^\/cs\/returns\/summary$/],
];

function normalPath(path) {
  // Express routing is case-insensitive and ignores a trailing slash; match the same way.
  return String(path || '/').toLowerCase().replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

export function supportAllowed(method, path) {
  const p = normalPath(path);
  if (p === '/desk-session') return true;
  if (!p.startsWith('/cs/')) return false;
  const m = String(method || 'GET').toUpperCase();
  return !OWNER_ONLY.some(([verb, re]) => (verb === '*' || verb === m) && re.test(p));
}

/** 'owner' | 'support' | null (wrong or missing password). */
export function deskRole(db, req) {
  const admin = (process.env.ADMIN_PASSWORD || '').trim();
  const got = String(req.get('x-admin-password') || '');
  if (admin && keysMatch(got, admin)) return 'owner';
  if (matchesSupport(db, got)) return 'support';
  if (!admin) return 'owner';
  return null;
}

export function createRequireAdmin(db) {
  return function requireAdmin(req, res, next) {
    if (req.deskRole === 'owner') return next();
    const role = req.deskRole || deskRole(db, req);
    if (!role) return res.status(401).json({ error: 'Admin password required.', admin_auth: true });
    req.deskRole = role;
    if (role === 'owner') return next();
    if (supportAllowed(req.method, req.path)) return next();
    return res.status(403).json({ error: 'Owner only.' });
  };
}

export function mountDeskSession(api, db) {
  api.get('/desk-session', (req, res) => {
    const role = req.deskRole || 'owner';
    res.json(role === 'owner' ? { role, support_password_set: supportPasswordSet(db) } : { role });
  });
  api.put('/support-password', (req, res) => {
    if (req.deskRole !== 'owner') return res.status(403).json({ error: 'Owner only.' });
    const password = req.body?.password;
    if (password != null && typeof password !== 'string') return res.status(400).json({ error: 'password must be a string.' });
    try {
      res.json({ ok: true, set: setSupportPassword(db, password || '') });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });
}
