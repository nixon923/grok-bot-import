// Gmail OAuth + REST adapter. Plain fetch, no new dependencies. Tokens live
// encrypted in cs_gmail_accounts and are never logged or returned by the API.
import { randomBytes } from 'node:crypto';
import { decrypt, encrypt } from '../crypto.js';

const SCOPES = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export function gmailClientConfigured() {
  return Boolean((process.env.GMAIL_OAUTH_CLIENT_ID || '').trim() && (process.env.GMAIL_OAUTH_CLIENT_SECRET || '').trim());
}

// OAuth state: AES-GCM-encrypted JSON binding the store + a nonce + an expiry.
// Tampering fails decryption, so the callback can trust what it opens.
export function makeOauthState(storeSlug) {
  return encrypt(JSON.stringify({ store: storeSlug, nonce: randomBytes(8).toString('hex'), exp: Date.now() + 10 * 60 * 1000 }));
}

export function openOauthState(state) {
  try {
    const parsed = JSON.parse(decrypt(state));
    if (!parsed.store || !parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function gmailAuthUrl(storeSlug, redirectUri) {
  const params = new URLSearchParams({
    client_id: (process.env.GMAIL_OAUTH_CLIENT_ID || '').trim(),
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state: makeOauthState(storeSlug),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function tokenRequest(body, fetchImpl = fetch) {
  const response = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error === 'invalid_grant' ? 'invalid_grant' : `Token request failed (${response.status}).`);
    error.code = data.error || response.status;
    throw error;
  }
  return data;
}

export async function exchangeCode(code, redirectUri, fetchImpl = fetch) {
  return tokenRequest({
    code,
    client_id: (process.env.GMAIL_OAUTH_CLIENT_ID || '').trim(),
    client_secret: (process.env.GMAIL_OAUTH_CLIENT_SECRET || '').trim(),
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  }, fetchImpl);
}

export function saveGmailTokens(db, storeSlug, { email, refresh_token, access_token, expires_in }) {
  const now = new Date().toISOString();
  const exp = Date.now() + (Number(expires_in) || 0) * 1000 - 60000;
  const existing = db.prepare('SELECT store_slug, refresh_token_enc FROM cs_gmail_accounts WHERE store_slug = ?').get(storeSlug);
  const refreshEnc = refresh_token ? encrypt(refresh_token) : existing?.refresh_token_enc || '';
  if (existing) {
    db.prepare(`UPDATE cs_gmail_accounts SET email = ?, refresh_token_enc = ?, access_token_enc = ?, access_token_exp = ?, connected_at = ?, last_error = NULL WHERE store_slug = ?`)
      .run(email || null, refreshEnc, access_token ? encrypt(access_token) : '', exp, now, storeSlug);
  } else {
    db.prepare(`INSERT INTO cs_gmail_accounts (store_slug, email, refresh_token_enc, access_token_enc, access_token_exp, connected_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(storeSlug, email || null, refreshEnc, access_token ? encrypt(access_token) : '', exp, now);
  }
}

export function gmailAccount(db, storeSlug) {
  const row = db.prepare('SELECT * FROM cs_gmail_accounts WHERE store_slug = ?').get(storeSlug);
  return row ? { ...row } : null;
}

export async function getAccessToken(db, storeSlug, fetchImpl = fetch) {
  const account = gmailAccount(db, storeSlug);
  if (!account?.refresh_token_enc) throw new Error('Gmail is not connected for this store.');
  if (account.access_token_enc && account.access_token_exp > Date.now()) {
    const cached = decrypt(account.access_token_enc);
    if (cached) return cached;
  }
  try {
    const data = await tokenRequest({
      refresh_token: decrypt(account.refresh_token_enc),
      client_id: (process.env.GMAIL_OAUTH_CLIENT_ID || '').trim(),
      client_secret: (process.env.GMAIL_OAUTH_CLIENT_SECRET || '').trim(),
      grant_type: 'refresh_token',
    }, fetchImpl);
    db.prepare('UPDATE cs_gmail_accounts SET access_token_enc = ?, access_token_exp = ?, last_error = NULL WHERE store_slug = ?')
      .run(encrypt(data.access_token), Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60000, storeSlug);
    return data.access_token;
  } catch (error) {
    db.prepare('UPDATE cs_gmail_accounts SET last_error = ? WHERE store_slug = ?')
      .run(error.message === 'invalid_grant' ? 'invalid_grant — reconnect Gmail' : error.message, storeSlug);
    throw error;
  }
}

async function gmailFetch(token, pathname, options = {}, fetchImpl = fetch) {
  const response = await fetchImpl(`${API}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Gmail ${pathname.split('?')[0]} failed (${response.status}).`);
  return data;
}

function headerValue(headers, name) {
  return headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';
}

function decodeBody(data) {
  if (!data) return '';
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

export function stripHtml(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractText(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) return decodeBody(payload.body.data);
  if (payload.mimeType === 'text/html' && payload.body?.data) return stripHtml(decodeBody(payload.body.data));
  for (const part of payload.parts || []) {
    if (part.mimeType === 'text/plain' && part.body?.data) return decodeBody(part.body.data);
  }
  for (const part of payload.parts || []) {
    const nested = extractText(part);
    if (nested) return nested;
  }
  return '';
}

function parseMessage(message) {
  const headers = message.payload?.headers || [];
  const collected = {};
  for (const name of ['Auto-Submitted', 'Precedence', 'X-Auto-Reply', 'List-Unsubscribe', 'Content-Type', 'Message-ID', 'References']) {
    const value = headerValue(headers, name);
    if (value) collected[name] = value;
  }
  return {
    id: message.id,
    threadId: message.threadId,
    from: headerValue(headers, 'From'),
    subject: headerValue(headers, 'Subject'),
    date: headerValue(headers, 'Date') || new Date(Number(message.internalDate) || Date.now()).toISOString(),
    headers: collected,
    bodyText: extractText(message.payload) || message.snippet || '',
  };
}

export function realGmailAdapter(db, storeSlug, fetchImpl = fetch) {
  return {
    mock: false,
    async listThreads({ newerThanDays = 7 } = {}) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const q = encodeURIComponent(`in:inbox -in:spam newer_than:${newerThanDays}d`);
      const threads = [];
      let pageToken = '';
      do {
        const data = await gmailFetch(token, `/threads?q=${q}&maxResults=100${pageToken ? `&pageToken=${pageToken}` : ''}`, {}, fetchImpl);
        threads.push(...(data.threads || []));
        pageToken = data.nextPageToken || '';
      } while (pageToken && threads.length < 500);
      return threads;
    },
    async getThread(threadId) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const data = await gmailFetch(token, `/threads/${threadId}?format=full`, {}, fetchImpl);
      return { id: data.id, messages: (data.messages || []).map(parseMessage) };
    },
    // Real send: only ever called from an explicit approve/bulk-send path.
    async send({ threadId, to, subject, body, inReplyTo, references, fromEmail }) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const finalSubject = /^re:/i.test(subject || '') ? subject : `Re: ${subject || ''}`.trim();
      const headerLines = [
        `From: ${fromEmail}`,
        `To: ${to}`,
        `Subject: ${finalSubject.replace(/[\r\n]/g, ' ')}`,
        inReplyTo ? `In-Reply-To: ${inReplyTo}` : '',
        references ? `References: ${references}` : '',
        'Content-Type: text/plain; charset="UTF-8"',
        'MIME-Version: 1.0',
      ].filter(Boolean);
      const mime = `${headerLines.join('\r\n')}\r\n\r\n${body}`;
      const raw = Buffer.from(mime, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return gmailFetch(token, '/messages/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw, threadId }),
      }, fetchImpl);
    },
  };
}
