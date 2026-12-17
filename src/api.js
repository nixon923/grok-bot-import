export class ApiError extends Error {
  constructor(message, { status, admin } = {}) {
    super(message);
    this.status = status;
    this.admin = Boolean(admin);
  }
}

let password = '';
try {
  password = sessionStorage.getItem('moar.admin') || '';
} catch {
  password = '';
}

export function setAdminPassword(value) {
  password = value || '';
  try {
    if (password) sessionStorage.setItem('moar.admin', password);
    else sessionStorage.removeItem('moar.admin');
  } catch {
    // sessionStorage can be blocked; the in-memory value still covers this tab.
  }
}

// "Working as" (support desk): a workflow role, not a security boundary.
export function csAgentId() {
  try { return localStorage.getItem('cs.agent') || ''; } catch { return ''; }
}

export function setCsAgentId(id) {
  try {
    if (id) localStorage.setItem('cs.agent', String(id));
    else localStorage.removeItem('cs.agent');
  } catch {
    // localStorage can be blocked; the picker then falls back to Admin on reload.
  }
}

export async function api(pathname, { method = 'GET', body } = {}) {
  const headers = {};
  if (password) headers['X-Admin-Password'] = password;
  if (String(pathname).startsWith('/api/cs/') && csAgentId()) headers['X-CS-Agent'] = csAgentId();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(pathname, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('The desk API is not reachable.');
  }
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 180) };
    }
  }
  if (!response.ok) {
    throw new ApiError(data.error || `Request failed (${response.status})`, {
      status: response.status,
      admin: Boolean(data.admin_auth),
    });
  }
  return data;
}
