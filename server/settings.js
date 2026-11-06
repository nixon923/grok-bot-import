import { randomBytes } from 'node:crypto';
import { secretHint } from './crypto.js';
import { getSetting, setSetting } from './db.js';

function fromEnvOrStore(db, envNames, settingKey) {
  for (const name of envNames) {
    const value = (process.env[name] || '').trim();
    if (value) return { value, source: 'env', env: name };
  }
  const stored = getSetting(db, settingKey);
  if (stored) return { value: stored, source: 'settings', env: '' };
  return { value: '', source: 'none', env: '' };
}

export function resolveBotKey(db) {
  return fromEnvOrStore(db, ['BOT_API_KEY'], 'bot_api_key');
}

export function resolveGemini(db) {
  const resolved = fromEnvOrStore(db, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], 'gemini_api_key');
  if (!resolved.value) return null;
  return resolved;
}

export function resolveModel(db) {
  return (process.env.GEMINI_MODEL || getSetting(db, 'gemini_model') || 'gemini-2.5-flash').trim();
}

export function resolveVertex(db) {
  const key = fromEnvOrStore(db, ['VERTEX_API_KEY'], 'vertex_api_key');
  const project = (process.env.VERTEX_PROJECT || getSetting(db, 'vertex_project') || '').trim();
  const location = (process.env.VERTEX_LOCATION || getSetting(db, 'vertex_location') || 'us-central1').trim();
  if (!key.value || !project) return null;
  return { apiKey: key.value, project, location, source: key.source };
}

export function copyMode(db) {
  if (resolveGemini(db)) return 'gemini';
  if (resolveVertex(db)) return 'vertex';
  return 'stub templates';
}

export function presentSettings(db, req) {
  const bot = resolveBotKey(db);
  const gemini = fromEnvOrStore(db, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], 'gemini_api_key');
  const vertexKey = fromEnvOrStore(db, ['VERTEX_API_KEY'], 'vertex_api_key');
  const openai = fromEnvOrStore(db, ['OPENAI_API_KEY'], 'openai_api_key');
  const projectEnv = (process.env.VERTEX_PROJECT || '').trim();
  const projectStored = getSetting(db, 'vertex_project');
  const locationEnv = (process.env.VERTEX_LOCATION || '').trim();
  const locationStored = getSetting(db, 'vertex_location');
  return {
    bot_api_key: bot.source === 'settings' ? bot.value : '',
    bot_api_key_source: bot.source,
    gemini_api_key_set: Boolean(gemini.value),
    gemini_api_key_hint: gemini.source === 'settings' ? secretHint(gemini.value) : '',
    gemini_api_key_source: gemini.source,
    gemini_model: resolveModel(db),
    vertex_api_key_set: Boolean(vertexKey.value),
    vertex_api_key_hint: vertexKey.source === 'settings' ? secretHint(vertexKey.value) : '',
    vertex_api_key_source: vertexKey.source,
    vertex_project: projectEnv || projectStored || '',
    vertex_project_source: projectEnv ? 'env' : projectStored ? 'settings' : 'none',
    vertex_location: locationEnv || locationStored || 'us-central1',
    vertex_location_source: locationEnv ? 'env' : locationStored ? 'settings' : 'default',
    openai_api_key_set: Boolean(openai.value),
    openai_api_key_source: openai.source,
    public_base_url: getSetting(db, 'public_base_url'),
    suggested_base_url: req ? `${req.protocol}://${req.get('host')}` : '',
    copy_order: ['gemini', 'vertex', 'stub'],
    admin_password: Boolean((process.env.ADMIN_PASSWORD || '').trim()),
  };
}

export function applySettings(db, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Settings body must be a JSON object.');
  }
  const warnings = [];
  if (body.rotate_bot_key) {
    if ((process.env.BOT_API_KEY || '').trim()) {
      throw new Error('BOT_API_KEY is set in the environment. Change it there.');
    }
    setSetting(db, 'bot_api_key', randomBytes(24).toString('hex'));
  } else if (typeof body.bot_api_key === 'string' && body.bot_api_key.trim()) {
    if ((process.env.BOT_API_KEY || '').trim()) {
      throw new Error('BOT_API_KEY is set in the environment. Change it there.');
    }
    const next = body.bot_api_key.trim();
    if (next.length < 16) throw new Error('Bot API key must be at least 16 characters.');
    setSetting(db, 'bot_api_key', next);
  }

  assignSecret(db, 'gemini_api_key', body.gemini_api_key, body.clear_gemini_api_key);
  assignSecret(db, 'vertex_api_key', body.vertex_api_key, body.clear_vertex_api_key);
  assignSecret(db, 'openai_api_key', body.openai_api_key, body.clear_openai_api_key);

  if (body.gemini_model != null && String(body.gemini_model).trim()) {
    const model = String(body.gemini_model).trim();
    if (!/^[\w.-]+$/.test(model)) throw new Error('Model name has unsupported characters.');
    setSetting(db, 'gemini_model', model);
  }
  if (body.vertex_project !== undefined) {
    const project = String(body.vertex_project || '').trim();
    if (project && !/^[\w.-]+$/.test(project)) throw new Error('Vertex project has unsupported characters.');
    if ((process.env.VERTEX_PROJECT || '').trim() && project) {
      warnings.push('VERTEX_PROJECT is set in the environment, so the saved project is unused.');
    }
    setSetting(db, 'vertex_project', project);
  }
  if (body.vertex_location !== undefined) {
    const location = String(body.vertex_location || '').trim();
    if (location && !/^[\w.-]+$/.test(location)) throw new Error('Vertex location has unsupported characters.');
    setSetting(db, 'vertex_location', location);
  }
  if (body.public_base_url !== undefined) {
    const url = String(body.public_base_url || '').trim().replace(/\/$/, '');
    if (url && !/^https?:\/\/.+/i.test(url)) {
      throw new Error('Public base URL must start with http:// or https://.');
    }
    setSetting(db, 'public_base_url', url);
  }
  if ((process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) && body.gemini_api_key) {
    warnings.push('A Gemini environment key is set, so the saved Gemini key is unused until you unset it.');
  }
  return warnings;
}

function assignSecret(db, key, value, clear) {
  if (clear) {
    setSetting(db, key, '');
    return;
  }
  if (typeof value === 'string' && value.trim()) setSetting(db, key, value.trim());
}
