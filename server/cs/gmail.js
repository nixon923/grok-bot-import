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

// The HTML part of a message, if any (newsletters, Shopify forms, rich replies).
export function extractHtml(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/html' && payload.body?.data) return decodeBody(payload.body.data);
  for (const part of payload.parts || []) {
    const nested = extractHtml(part);
    if (nested) return nested;
  }
  return '';
}

// Attachment metadata (photos of damage, labels). The bytes stay in Gmail and are
// fetched on demand by the desk (attachment_id); inline images keep their Content-ID.
export function listAttachments(payload, out = []) {
  if (!payload) return out;
  if (payload.body?.attachmentId && (payload.filename || /^image\//i.test(payload.mimeType || ''))) {
    const cid = String(headerValue(payload.headers || [], 'Content-ID') || '').replace(/[<>]/g, '').trim();
    out.push({
      filename: String(payload.filename || `image-${out.length + 1}`).slice(0, 120),
      mime_type: payload.mimeType || '',
      size: Number(payload.body.size) || 0,
      attachment_id: payload.body.attachmentId,
      ...(cid ? { content_id: cid } : {}),
    });
  }
  for (const part of payload.parts || []) listAttachments(part, out);
  return out;
}

export function parseMessage(message) {
  const headers = message.payload?.headers || [];
  const collected = {};
  for (const name of ['Auto-Submitted', 'Precedence', 'X-Auto-Reply', 'List-Unsubscribe', 'Content-Type', 'Message-ID', 'References', 'To', 'Cc', 'Delivered-To', 'X-Original-To', 'Reply-To', 'In-Reply-To']) {
    const value = headerValue(headers, name);
    if (value) collected[name] = value;
  }
  return {
    id: message.id,
    threadId: message.threadId,
    from: headerValue(headers, 'From'),
    to: headerValue(headers, 'To'),
    labelIds: message.labelIds || [],
    subject: headerValue(headers, 'Subject'),
    date: headerValue(headers, 'Date') || new Date(Number(message.internalDate) || Date.now()).toISOString(),
    headers: collected,
    bodyText: extractText(message.payload) || message.snippet || '',
    bodyHtml: extractHtml(message.payload),
    attachments: listAttachments(message.payload),
  };
}

// RFC 2047 for header text that is not plain ASCII.
export function encodeHeaderText(text) {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function displayName(name) {
  return String(name || '').replace(/[\r\n"]/g, '').trim();
}

function wrap76(base64) {
  return base64.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
}

// Build the raw MIME for a reply. Exported so the format can be unit-tested.
export function buildMime({ to, subject, body, inReplyTo, references, fromEmail, fromName }) {
  const finalSubject = /^re:/i.test(subject || '') ? subject : `Re: ${subject || ''}`.trim();
  const name = displayName(fromName);
  const from = name ? `${encodeHeaderText(name).startsWith('=?') ? encodeHeaderText(name) : `"${name}"`} <${fromEmail}>` : String(fromEmail);
  const headerLines = [
    `From: ${from}`,
    `To: ${String(to).replace(/[\r\n]/g, '')}`,
    `Subject: ${encodeHeaderText(finalSubject)}`,
    inReplyTo ? `In-Reply-To: ${String(inReplyTo).replace(/[\r\n]/g, '')}` : '',
    references ? `References: ${String(references).replace(/[\r\n]/g, '')}` : '',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ].filter(Boolean);
  const encoded = wrap76(Buffer.from(String(body || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64'));
  return `${headerLines.join('\r\n')}\r\n\r\n${encoded}`;
}

function b64url(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Send-as aliases on the mailbox. Works with the existing gmail.readonly scope;
// a refusal is a warning, never a failure.
export async function checkSendAs(db, mailboxSlug, fetchImpl = fetch) {
  try {
    const token = await getAccessToken(db, mailboxSlug, fetchImpl);
    const data = await gmailFetch(token, '/settings/sendAs', {}, fetchImpl);
    const aliases = (data.sendAs || []).map((row) => ({
      email: String(row.sendAsEmail || '').toLowerCase(),
      verified: row.verificationStatus ? row.verificationStatus === 'accepted' : true,
      isDefault: Boolean(row.isDefault || row.isPrimary),
    }));
    return { ok: true, aliases, error: null };
  } catch (error) {
    const forbidden = /\((?:401|403)\)/.test(error.message);
    return { ok: false, aliases: [], error: forbidden ? 'cannot verify aliases' : error.message };
  }
}

// What address Gmail actually put in From (it silently rewrites unverified aliases).
export async function verifySentFrom(token, messageId, expectedEmail, fetchImpl = fetch) {
  try {
    const data = await gmailFetch(token, `/messages/${messageId}?format=metadata&metadataHeaders=From`, {}, fetchImpl);
    const from = headerValue(data.payload?.headers || [], 'From');
    const match = from.match(/<([^>]+)>/);
    const actual = String(match ? match[1] : from).trim().toLowerCase();
    return { actual, ok: !expectedEmail || actual === String(expectedEmail).trim().toLowerCase() };
  } catch (error) {
    return { actual: '', ok: true, error: error.message };
  }
}

// Everything except Spam, Trash, Chats and Drafts-only threads. Own-only threads are
// dropped cheaply by the ingest's own-reply guard.
export const INTAKE_QUERY = (days) => `newer_than:${days}d -in:spam -in:trash -in:chats -in:drafts`;

async function listThreadIds(token, query, cap, fetchImpl) {
  const q = encodeURIComponent(query);
  const out = [];
  let pageToken = '';
  do {
    const data = await gmailFetch(token, `/threads?q=${q}&maxResults=${Math.min(100, cap)}${pageToken ? `&pageToken=${pageToken}` : ''}`, {}, fetchImpl);
    out.push(...(data.threads || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken && out.length < cap);
  return out.slice(0, cap);
}

export function realGmailAdapter(db, storeSlug, fetchImpl = fetch) {
  return {
    mock: false,
    async listThreads({ newerThanDays = 7, maxThreads = 500 } = {}) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const list = (query, cap) => listThreadIds(token, query, cap, fetchImpl);
      // v4: all mail, not only the Inbox. Gmail filters that skip the Inbox, labels, Grok
      // or a person archiving a thread used to hide real customers from the desk.
      const threads = await list(INTAKE_QUERY(newerThanDays), maxThreads);
      // Real customers sometimes land in Spam: scan it too; ingest keeps only order matches.
      let spam = [];
      try {
        spam = await list(`in:spam newer_than:${Math.min(newerThanDays, 30)}d`, 100);
      } catch { /* spam scan is best effort */ }
      const seen = new Set(threads.map((t) => t.id));
      return [...threads, ...spam.filter((t) => !seen.has(t.id)).map((t) => ({ ...t, spam: true }))];
    },
    // Find threads with a Gmail search ("from:jane@x.com", a subject) for "find a missing email".
    async searchThreads(query, { max = 10 } = {}) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      return listThreadIds(token, `${String(query || '').slice(0, 200)} -in:trash -in:chats`, max, fetchImpl);
    },
    async getMessage(messageId) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      return parseMessage(await gmailFetch(token, `/messages/${encodeURIComponent(messageId)}?format=full`, {}, fetchImpl));
    },
    // Raw bytes of one attachment (base64url from Gmail -> Buffer).
    async getAttachment(messageId, attachmentId) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const data = await gmailFetch(token, `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, {}, fetchImpl);
      return Buffer.from(String(data.data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    },
    async getThread(threadId) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const data = await gmailFetch(token, `/threads/${threadId}?format=full`, {}, fetchImpl);
      return { id: data.id, messages: (data.messages || []).map(parseMessage) };
    },
    async accessToken() {
      return getAccessToken(db, storeSlug, fetchImpl);
    },
    async verifySentFrom(messageId, expectedEmail) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      return verifySentFrom(token, messageId, expectedEmail, fetchImpl);
    },
    // Real send: only ever called from an explicit human-click send path.
    async send({ threadId, to, subject, body, inReplyTo, references, fromEmail, fromName }) {
      const token = await getAccessToken(db, storeSlug, fetchImpl);
      const raw = b64url(buildMime({ to, subject, body, inReplyTo, references, fromEmail, fromName }));
      return gmailFetch(token, '/messages/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw, threadId }),
      }, fetchImpl);
    },
  };
}
