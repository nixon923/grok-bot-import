import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SALT = 'moar-brands-import-v1';
const APP_SALT = 'moar-shopify-app-secret-v1';
let key;
let appKey;
let decryptWarned = false;
let appDecryptWarned = false;

export function initCrypto(dataDir) {
  let secret = (process.env.ENCRYPTION_KEY || '').trim();
  if (!secret) {
    const file = path.join(dataDir, 'encryption.key');
    if (fs.existsSync(file)) {
      secret = fs.readFileSync(file, 'utf8').trim();
    } else {
      secret = randomBytes(32).toString('hex');
      fs.writeFileSync(file, `${secret}\n`, { mode: 0o600 });
    }
  }
  key = scryptSync(secret, SALT, 32);
  const appSecret = (process.env.APP_SECRET || '').trim();
  appKey = appSecret ? scryptSync(appSecret, APP_SALT, 32) : null;
}

function seal(secretKey, plain) {
  if (plain == null || plain === '') return '';
  if (!secretKey) throw new Error('Encryption is not ready.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function openSecret(secretKey, payload, onFail) {
  if (!payload) return '';
  if (!secretKey) return '';
  try {
    const [version, ivB64, tagB64, dataB64] = String(payload).split(':');
    if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) return onFail();
    const decipher = createDecipheriv('aes-256-gcm', secretKey, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } catch {
    return onFail();
  }
}

// v7: short signature for public links (supplier photo links). Same key as encrypt().
export function signValue(text) {
  if (!key) throw new Error('Encryption is not ready.');
  return createHmac('sha256', key).update(String(text)).digest('base64url').slice(0, 24);
}

export function encrypt(plain) {
  return seal(key, plain);
}

export function decrypt(payload) {
  if (!payload) return '';
  if (!key) throw new Error('Encryption is not ready.');
  return openSecret(key, payload, failDecrypt);
}

export function encryptAppSecret(plain) {
  if (plain == null || plain === '') return '';
  if (!appKey) throw new Error('Set APP_SECRET before saving Shopify app credentials.');
  return seal(appKey, plain);
}

export function decryptAppSecret(payload) {
  return openSecret(appKey, payload, failAppDecrypt);
}

function failDecrypt() {
  if (!decryptWarned) {
    decryptWarned = true;
    console.error(
      'A stored secret could not be decrypted. If ENCRYPTION_KEY changed, paste tokens again in Settings.',
    );
  }
  return '';
}

function failAppDecrypt() {
  if (!appDecryptWarned) {
    appDecryptWarned = true;
    console.error('A Shopify app secret could not be decrypted. If APP_SECRET changed, paste the client id and secret again.');
  }
  return '';
}

export function keysMatch(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export function secretHint(value) {
  if (!value) return '';
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}
