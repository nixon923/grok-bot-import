import { createSign } from 'node:crypto';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const cache = new Map();

export function parseServiceAccount(input) {
  let value = input;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) throw new Error('Service account JSON is empty.');
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('Service account JSON could not be parsed.');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Service account JSON must be an object.');
  }
  const type = String(value.type || '');
  const clientEmail = String(value.client_email || '').trim();
  const privateKey = String(value.private_key || '');
  const projectId = String(value.project_id || '').trim();
  if (type !== 'service_account') throw new Error('Service account JSON must have type "service_account".');
  if (!clientEmail || !clientEmail.includes('@')) throw new Error('Service account JSON needs a client_email.');
  if (!privateKey.includes('PRIVATE KEY')) throw new Error('Service account JSON needs a private_key.');
  if (projectId && !/^[\w.-]+$/.test(projectId)) throw new Error('Service account project_id has unsupported characters.');
  return {
    type,
    client_email: clientEmail,
    private_key: privateKey,
    project_id: projectId,
    token_uri: TOKEN_URL,
  };
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

export function signServiceAccountJwt(credentials, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: credentials.client_email,
    scope: SCOPE,
    aud: credentials.token_uri || TOKEN_URL,
    iat,
    exp: iat + 3600,
  }));
  const unsigned = `${header}.${claim}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  let signature;
  try {
    signature = signer.sign(credentials.private_key).toString('base64url');
  } catch {
    throw new Error('Service account private_key could not be used to sign.');
  }
  return { jwt: `${unsigned}.${signature}`, exp: iat + 3600 };
}

export async function mintServiceAccountToken(credentials, fetchImpl = fetch) {
  const cached = cache.get(credentials.client_email);
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp > now + 60) return cached.token;
  const { jwt, exp } = signServiceAccountJwt(credentials);
  let response;
  try {
    response = await fetchImpl(credentials.token_uri || TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error('Could not reach Google to exchange the service account token.');
  }
  const text = await response.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  if (!response.ok || !body.access_token) {
    const reason = body.error_description || body.error || `HTTP ${response.status}`;
    throw new Error(`Vertex service account was rejected (${String(reason).slice(0, 180)}).`);
  }
  cache.set(credentials.client_email, { token: body.access_token, exp });
  return body.access_token;
}

export function clearTokenCache() {
  cache.clear();
}
