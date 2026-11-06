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

export async function api(pathname, { method = 'GET', body } = {}) {
  const headers = {};
  if (password) headers['X-Admin-Password'] = password;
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
