import { randomBytes } from 'node:crypto';
import { secretHint } from './crypto.js';
import { getSetting, setSetting } from './db.js';
import { parseServiceAccount } from './vertexAuth.js';
import { DEFAULT_CLAUDE_MODEL } from './claude.js';
import { defaultReportingTz, getReportingTz, setReportingTz, tzLabel } from './lib/reportingDay.js';
import { applyCopyQueueSettings, presentCopyQueueSettings } from './copyQueue.js';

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

export function resolveKieModel(db) {
  return (process.env.KIE_IMAGE_MODEL || getSetting(db, 'kie_image_model') || 'nano-banana-2-1').trim();
}

export function resolveKieKey() {
  const value = (process.env.KIE_API_KEY || '').trim();
  return { value, source: value ? 'env' : 'none' };
}

export function resolveVertexProject(db) {
  const fromProject = (process.env.VERTEX_PROJECT || '').trim();
  if (fromProject) return { value: fromProject, source: 'env', env: 'VERTEX_PROJECT' };
  const fromId = (process.env.VERTEX_PROJECT_ID || '').trim();
  if (fromId) return { value: fromId, source: 'env', env: 'VERTEX_PROJECT_ID' };
  const stored = getSetting(db, 'vertex_project');
  if (stored) return { value: stored, source: 'settings', env: '' };
  return { value: '', source: 'none', env: '' };
}

export function resolveVertexLocation(db) {
  const fromEnv = (process.env.VERTEX_LOCATION || '').trim();
  if (fromEnv) return { value: fromEnv, source: 'env' };
  const stored = getSetting(db, 'vertex_location');
  if (stored) return { value: stored, source: 'settings' };
  return { value: 'us-central1', source: 'default' };
}

export function resolveServiceAccount(db) {
  const fromEnv = (process.env.VERTEX_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '').trim();
  if (fromEnv) {
    try {
      return { credentials: parseServiceAccount(fromEnv), source: 'env' };
    } catch (error) {
      return { credentials: null, source: 'env', error: error.message };
    }
  }
  const stored = getSetting(db, 'vertex_service_account_json');
  if (!stored) return { credentials: null, source: 'none' };
  try {
    return { credentials: parseServiceAccount(stored), source: 'settings' };
  } catch (error) {
    return { credentials: null, source: 'settings', error: error.message };
  }
}

export function resolveVertex(db) {
  const key = fromEnvOrStore(db, ['VERTEX_API_KEY'], 'vertex_api_key');
  const account = resolveServiceAccount(db);
  const project = resolveVertexProject(db);
  const location = resolveVertexLocation(db);
  const projectId = project.value || account.credentials?.project_id || '';
  if (!projectId) return null;
  if (account.credentials) {
    return {
      mode: 'service_account',
      credentials: account.credentials,
      project: projectId,
      location: location.value || 'us-central1',
      source: account.source,
      apiKey: '',
    };
  }
  if (!key.value) return null;
  return {
    mode: 'api_key',
    apiKey: key.value,
    credentials: null,
    project: projectId,
    location: location.value || 'us-central1',
    source: key.source,
  };
}

export function resolveClaudeKey(db) {
  return fromEnvOrStore(db, ['ANTHROPIC_API_KEY'], 'anthropic_api_key');
}

export function resolveClaudeModel(db) {
  return (process.env.CLAUDE_COPY_MODEL || getSetting(db, 'claude_model') || DEFAULT_CLAUDE_MODEL).trim();
}

/** Claude copy override: on only when the toggle is on and a key is set. */
export function resolveClaude(db) {
  const enabled = getSetting(db, 'claude_copy_enabled') === '1';
  const key = resolveClaudeKey(db);
  return { enabled, apiKey: key.value, model: resolveClaudeModel(db), source: key.source };
}

export function copyMode(db) {
  const claude = resolveClaude(db);
  if (claude.enabled && claude.apiKey) return 'claude';
  if (resolveVertex(db)) return 'vertex';
  if (resolveGemini(db)) return 'gemini';
  return 'stub templates';
}

export function presentSettings(db, req) {
  const bot = resolveBotKey(db);
  const gemini = fromEnvOrStore(db, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], 'gemini_api_key');
  const vertexKey = fromEnvOrStore(db, ['VERTEX_API_KEY'], 'vertex_api_key');
  const openai = fromEnvOrStore(db, ['OPENAI_API_KEY'], 'openai_api_key');
  const project = resolveVertexProject(db);
  const location = resolveVertexLocation(db);
  const account = resolveServiceAccount(db);
  const vertex = resolveVertex(db);
  const claude = resolveClaude(db);
  return {
    bot_api_key: bot.source === 'settings' ? bot.value : '',
    bot_api_key_source: bot.source,
    gemini_connected: Boolean(gemini.value),
    gemini_api_key_set: Boolean(gemini.value),
    gemini_api_key_hint: gemini.source === 'settings' ? secretHint(gemini.value) : '',
    gemini_api_key_source: gemini.source,
    gemini_model: resolveModel(db),
    kie_configured: Boolean(resolveKieKey().value),
    kie_model: resolveKieModel(db),
    kie_source: resolveKieKey().source,
    vertex_connected: Boolean(vertex),
    vertex_mode: vertex?.mode || 'none',
    vertex_api_key_set: Boolean(vertexKey.value),
    vertex_api_key_hint: vertexKey.source === 'settings' ? secretHint(vertexKey.value) : '',
    vertex_api_key_source: vertexKey.source,
    vertex_project: project.value || account.credentials?.project_id || '',
    vertex_project_source: project.source === 'none' && account.credentials?.project_id ? 'service_account' : project.source,
    vertex_project_env: project.env,
    vertex_location: location.value,
    vertex_location_source: location.source,
    vertex_service_account_set: Boolean(account.credentials),
    vertex_service_account_email: account.credentials?.client_email || '',
    vertex_service_account_source: account.source,
    vertex_service_account_error: account.error || '',
    openai_api_key_set: Boolean(openai.value),
    openai_api_key_source: openai.source,
    claude_copy_enabled: claude.enabled,
    claude_active: Boolean(claude.enabled && claude.apiKey),
    claude_api_key_set: Boolean(claude.apiKey),
    claude_api_key_hint: claude.source === 'settings' ? secretHint(claude.apiKey) : '',
    claude_api_key_source: claude.source,
    claude_model: claude.model,
    claude_model_source: (process.env.CLAUDE_COPY_MODEL || '').trim() ? 'env' : 'settings',
    copy_mode: copyMode(db),
    reporting_tz: getReportingTz(db),
    reporting_tz_label: tzLabel(getReportingTz(db)),
    reporting_tz_default: defaultReportingTz(),
    ...presentCopyQueueSettings(db),
    public_base_url: getSetting(db, 'public_base_url'),
    suggested_base_url: req ? `${req.protocol}://${req.get('host')}` : '',
    copy_order: claude.enabled && claude.apiKey ? ['claude', 'vertex', 'gemini', 'stub'] : ['vertex', 'gemini', 'stub'],
    admin_password: Boolean((process.env.ADMIN_PASSWORD || '').trim()),
  };
}

export function applySettings(db, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Settings body must be a JSON object.');
  }
  const warnings = [];
  if (body.reporting_tz !== undefined) {
    const before = getReportingTz(db);
    if (setReportingTz(db, body.reporting_tz) !== before) warnings.push('Reports are moving to the new time zone. Past days update over the next few minutes.');
  }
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
  assignSecret(db, 'anthropic_api_key', body.anthropic_api_key, body.clear_anthropic_api_key);
  if ((process.env.ANTHROPIC_API_KEY || '').trim() && body.anthropic_api_key) {
    warnings.push('ANTHROPIC_API_KEY is set in the environment, so the saved Anthropic key is unused.');
  }
  if (body.claude_copy_enabled !== undefined) {
    setSetting(db, 'claude_copy_enabled', body.claude_copy_enabled === true || body.claude_copy_enabled === '1' ? '1' : '');
    if (body.claude_copy_enabled === true && !resolveClaudeKey(db).value) {
      warnings.push('Claude copy is on, but no Anthropic key is set. Copy keeps using Vertex until you add one.');
    }
  }
  if (body.claude_model != null && String(body.claude_model).trim()) {
    const model = String(body.claude_model).trim();
    if (!/^claude-[\w.-]+$/.test(model)) throw new Error('Claude model must start with claude-.');
    setSetting(db, 'claude_model', model);
  }
  if (body.clear_vertex_service_account) {
    setSetting(db, 'vertex_service_account_json', '');
  } else if (body.vertex_service_account_json) {
    const parsed = parseServiceAccount(body.vertex_service_account_json);
    setSetting(db, 'vertex_service_account_json', JSON.stringify(parsed));
    if ((process.env.VERTEX_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '').trim()) {
      warnings.push('A Vertex service account is set in the environment, so the saved service account is unused.');
    }
  }

  if (body.gemini_model != null && String(body.gemini_model).trim()) {
    const model = String(body.gemini_model).trim();
    if (!/^[\w.-]+$/.test(model)) throw new Error('Model name has unsupported characters.');
    setSetting(db, 'gemini_model', model);
  }
  if (body.kie_image_model != null && String(body.kie_image_model).trim()) {
    const model = String(body.kie_image_model).trim();
    if (!/^[\w.-]+$/.test(model)) throw new Error('Image model name has unsupported characters.');
    setSetting(db, 'kie_image_model', model);
  }
  if (body.vertex_project !== undefined) {
    const project = String(body.vertex_project || '').trim();
    if (project && !/^[\w.-]+$/.test(project)) throw new Error('Vertex project has unsupported characters.');
    if (((process.env.VERTEX_PROJECT || '').trim() || (process.env.VERTEX_PROJECT_ID || '').trim()) && project) {
      warnings.push('VERTEX_PROJECT or VERTEX_PROJECT_ID is set in the environment, so the saved project is unused.');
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
  warnings.push(...applyCopyQueueSettings(db, body));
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
