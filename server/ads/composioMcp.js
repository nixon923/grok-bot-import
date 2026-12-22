// Composio Connect MCP transport for Google Ads GAQL reads (consumer `ck_` key).
// Read-only: the only tool ever run is GOOGLEADS_SEARCH_STREAM_GAQL.
//
// Why the workbench: COMPOSIO_MULTI_EXECUTE_TOOL truncates large results to a
// preview (2 of 3,568 rows for one day). COMPOSIO_REMOTE_WORKBENCH runs Python
// in Composio's sandbox, where run_composio_tool returns every row. The sandbox
// gzips the rows to a base64 file and we read it back in chunks that fit its
// ~40,000-character stdout limit. Every pull is checked twice: the reassembled
// rows must match the sandbox's own count and sums exactly, and (for shopping
// pulls) the per-day sums must match an un-segmented GAQL total for the same days.
import { countComposioCall, sourceForSlug } from '../composioMeter.js';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { adsToolArgs, digits, explainGoogleAdsError } from './googleAdsArgs.js';

export const MCP_URL_DEFAULT = 'https://connect.composio.dev/mcp';
export const CHUNK = 30000; // chars per stdout read; the sandbox cuts stdout near 40,000
export const INLINE = 24000; // first part rides along with the summary (tool logs share that stdout)

export const DEFAULT_GOOGLEADS_COMPOSIO_ACCOUNT = 'googleads_coft-refall';

export const NOT_CONFIGURED_CONNECTION = 'not_configured: missing Google Ads connection';

// R86: migration source only. Runtime never reads this; the saved
// ads_accounts.composio_googleads_account is the single source per store.
export const STORE_GOOGLEADS_COMPOSIO_DEFAULTS = {
  'adler-house': 'googleads_coft-refall',
  'adler-bay': 'googleads_chest-damped',
};

export function defaultComposioGoogleAdsAccount(storeSlug) {
  return STORE_GOOGLEADS_COMPOSIO_DEFAULTS[String(storeSlug || '')] || '';
}

/**
 * R86: the one resolver. Saved ads_accounts.composio_googleads_account for the
 * store, else ''. No slug defaults, no env fallback, never the Adler House login.
 */
export function googleAdsAccountForStore(db, slug) {
  const row = db
    .prepare(`SELECT composio_googleads_account FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`)
    .get(String(slug || ''));
  return String(row?.composio_googleads_account || '').trim();
}

/**
 * Connected-account alias for Google Ads.
 * A saved override wins. With a store slug and no override: '' (blocked).
 * Only a call with neither (legacy, store-less callers) uses the env default.
 */
export function composioGoogleAdsAccount(accountOverride = null, storeSlug = null) {
  if (accountOverride && String(accountOverride).trim()) return String(accountOverride).trim();
  if (storeSlug) return '';
  const value = (process.env.GOOGLEADS_COMPOSIO_ACCOUNT || DEFAULT_GOOGLEADS_COMPOSIO_ACCOUNT).trim();
  return value || DEFAULT_GOOGLEADS_COMPOSIO_ACCOUNT;
}

/** Tracking variant: saved override or ''. Same rule as the resolver, no slug defaults. */
export function strictComposioGoogleAdsAccount(accountOverride = null) {
  return accountOverride && String(accountOverride).trim() ? String(accountOverride).trim() : '';
}

const MARK = /MOAR<([\s\S]*?)>MOAR/;

export function mcpError(message, code = 'MCP_ERROR') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sessionId() {
  return (process.env.COMPOSIO_SESSION_ID || '').trim() || 'moar-ads';
}

// One JSON-RPC tools/call. Returns the parsed tool text (Composio's {successful, data, error}).
export async function mcpCall(name, args, { fetchImpl = fetch, stats } = {}) {
  const key = (process.env.COMPOSIO_API_KEY || '').trim();
  if (!key) throw mcpError('COMPOSIO_API_KEY is not set on the server.', 'NO_KEY');
  const url = process.env.COMPOSIO_MCP_URL || MCP_URL_DEFAULT;
  if (stats) stats.mcp_calls = (stats.mcp_calls || 0) + 1;
  // R108: count every Composio call (free plan budget).
  countComposioCall(sourceForSlug(name === 'COMPOSIO_MULTI_EXECUTE_TOOL' ? (args?.tools?.[0]?.tool_slug || name) : name));
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-consumer-api-key': key,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomInt(1, 1e9), method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(Number(process.env.COMPOSIO_MCP_TIMEOUT_MS) || 180000),
  });
  const text = await res.text();
  if (!res.ok) throw mcpError(`Composio MCP HTTP ${res.status}`, res.status === 401 ? 'UNAUTHORIZED' : `HTTP_${res.status}`);
  const envelope = parseRpc(text);
  if (envelope.error) throw mcpError(`Composio MCP: ${envelope.error.message || 'error'}`);
  const content = envelope.result?.content || [];
  const body = content.find((part) => part.type === 'text')?.text || '';
  let parsed;
  try { parsed = JSON.parse(body); } catch { throw mcpError(`Composio MCP returned non-JSON: ${body.slice(0, 160)}`); }
  if (envelope.result?.isError || parsed.successful === false) {
    const detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    throw mcpError(detail || 'Composio tool call failed', 'TOOL_ERROR');
  }
  return parsed;
}

// Runs ONE named Composio tool through the Connect MCP server. Connect only
// exposes COMPOSIO_* meta-tools, so app tools (GOOGLE_MERCHANT_*, GOOGLEADS_*)
// must go through COMPOSIO_MULTI_EXECUTE_TOOL. Callers run their own guards
// BEFORE calling this. Fails closed on any error, a slug mismatch, or a
// response that was offloaded to the workbench (inline data may be a preview).
export function buildMultiExecuteArgs(slug, args, { account, thought, googleadsAccount } = {}) {
  const item = { tool_slug: slug, arguments: args || {} };
  const resolved = String(slug || '').startsWith('GOOGLEADS_')
    ? composioGoogleAdsAccount(googleadsAccount || null)
    : account;
  if (resolved) item.account = String(resolved);
  return {
    tools: [item],
    sync_response_to_workbench: false,
    thought: thought || `MOAR server call: ${slug}`,
    current_step: 'EXECUTING',
    session_id: sessionId(),
  };
}

// Walk a failed result to find the deepest meaningful error message.
// Composio's wrapper often says "N out of N tool failed"; the real Google
// error is nested one or two levels deeper in result.response.
function extractDeepError(result, slug) {
  const wrap = typeof result.error === 'string' ? result.error
    : (result.error?.message ? String(result.error.message) : '');

  const response = result.response ?? {};

  // response.error
  let respErr = '';
  if (response.error != null) {
    respErr = typeof response.error === 'string' ? response.error
      : (response.error?.message ? String(response.error.message) : JSON.stringify(response.error).slice(0, 400));
  }

  // response.data — object or stringified JSON
  let dataErr = '';
  let dataObj = response.data;
  if (typeof dataObj === 'string') {
    try { dataObj = JSON.parse(dataObj); } catch { dataErr = dataObj.slice(0, 400); dataObj = null; }
  }
  if (dataObj && typeof dataObj === 'object') {
    const d = dataObj;
    dataErr = (d.message ? String(d.message) : '')
      || (d.error ? (typeof d.error === 'string' ? d.error : JSON.stringify(d.error).slice(0, 400)) : '')
      || (d.failure ? JSON.stringify(d.failure).slice(0, 400) : '');
    if (!dataErr) dataErr = JSON.stringify(d).slice(0, 400);
  }

  // Pick the deepest non-"N out of N tool failed" non-empty message
  const WRAPPER = /^\d+ out of \d+ tool/i;
  const best = [dataErr, respErr].find(s => s && !WRAPPER.test(s))
    || (wrap && !WRAPPER.test(wrap) ? wrap : '')
    || `Composio tool ${slug} failed.`;
  return String(best).trim();
}

export async function mcpExecuteTool(slug, args, { fetchImpl = fetch, stats, account, thought, googleadsAccount } = {}) {
  const parsed = await mcpCall('COMPOSIO_MULTI_EXECUTE_TOOL', buildMultiExecuteArgs(slug, args, { account, thought, googleadsAccount }), { fetchImpl, stats });
  const data = parsed.data || {};
  const results = Array.isArray(data.results) ? data.results : [];
  const result = results.find((r) => r && r.index === 0) || results[0];
  if (!result) throw mcpError(`Composio returned no result for ${slug}.`, 'TOOL_ERROR');
  if (result.tool_slug && result.tool_slug !== slug) {
    throw mcpError(`Composio result slug mismatch: expected ${slug}, got ${result.tool_slug}.`, 'TOOL_ERROR');
  }
  if (result.error || Number(data.error_count) > 0) {
    const rawDetail = extractDeepError(result, slug);
    const operation = slug === 'GOOGLEADS_MUTATE_CONVERSION_ACTIONS' ? 'mutate_conversion_action' : undefined;
    const { message } = explainGoogleAdsError(rawDetail, { operation });
    console.error(`[composio] ${slug} failed:`, rawDetail);
    throw mcpError(message, 'TOOL_ERROR');
  }
  if (data.remote_file_info) {
    throw mcpError(`Composio response for ${slug} was too large to return inline.`, 'TOO_LARGE');
  }
  const response = result.response ?? {};
  if (response && response.successful === false) {
    const rawDetail = typeof response.error === 'string' ? response.error
      : (response.error?.message ? String(response.error.message) : `Composio tool ${slug} failed.`);
    const operation = slug === 'GOOGLEADS_MUTATE_CONVERSION_ACTIONS' ? 'mutate_conversion_action' : undefined;
    const { message } = explainGoogleAdsError(rawDetail, { operation });
    console.error(`[composio] ${slug} response failed:`, rawDetail);
    throw mcpError(message, 'TOOL_ERROR');
  }
  return response && Object.prototype.hasOwnProperty.call(response, 'data') ? response.data : response;
}

// The endpoint answers as SSE ("data: {...}") or plain JSON.
export function parseRpc(text) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.startsWith('data: '));
  const candidates = lines.length ? lines.map((line) => line.slice(6)) : [String(text)];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const json = JSON.parse(candidates[i]);
      if (json && (json.result || json.error)) return json;
    } catch { /* keep looking */ }
  }
  throw mcpError('Composio MCP returned an unreadable response.');
}

// Runs Python in the Composio workbench and returns the text between MOAR< >MOAR.
export async function workbench(code, { fetchImpl, stats } = {}) {
  const parsed = await mcpCall('COMPOSIO_REMOTE_WORKBENCH', {
    code_to_execute: code,
    thought: 'Read-only Google Ads report pull for the MOAR ads dashboard',
    current_step: 'FETCHING',
    session_id: sessionId(),
  }, { fetchImpl, stats });
  const data = parsed.data || {};
  const stdout = String(data.stdout || '');
  const match = MARK.exec(stdout);
  if (!match) {
    const why = String(data.error || data.stderr || '').slice(0, 300) || 'no output marker (stdout cut short?)';
    throw mcpError(`Composio workbench failed: ${why}`, 'WORKBENCH');
  }
  return match[1];
}

// Python run inside the sandbox. P (base64 JSON) carries every parameter, so no
// query text is ever spliced into code.
function mainCode(params) {
  const p64 = Buffer.from(JSON.stringify(params)).toString('base64');
  return `
import json, gzip, base64, os
P_B64 = "${p64}"
P = json.loads(base64.b64decode(P_B64).decode())

def rows_of(res):
    d = res["data"] if "data" in res else res
    if isinstance(d, list):
        out = []
        for c in d:
            out.extend(list(c.get("results") or []))
        return out
    return list(d.get("results") or [])

import contextlib, io, datetime
CALLS = [0]

def gaql(q):
    CALLS[0] += 1
    # Tool logs print to stdout; keep them out so the 40k stdout budget is ours.
    with contextlib.redirect_stdout(io.StringIO()):
        args = {"query": q, "customer_id": P["customer_id"]}
        if P.get("login_customer_id"):
            args["login_customer_id"] = P["login_customer_id"]
        res, err = run_composio_tool("GOOGLEADS_SEARCH_STREAM_GAQL", args, account=P["account"])
    if err:
        raise Exception(str(err))
    return rows_of(res)

def day(s):
    return datetime.date.fromisoformat(s)

def window_rows(a, b):
    # One GAQL per window; a window too big for Composio's response cap is halved.
    try:
        return gaql(P["query"].replace("__FROM__", a).replace("__TO__", b))
    except Exception as e:
        text = str(e)
        if a != b and ("PayloadTooLarge" in text or "too large" in text.lower() or "413" in text):
            span = (day(b) - day(a)).days
            mid = day(a) + datetime.timedelta(days=span // 2)
            return window_rows(a, mid.isoformat()) + window_rows((mid + datetime.timedelta(days=1)).isoformat(), b)
        raise

def pick(d, *keys):
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return 0

def num(v):
    try:
        return float(v)
    except Exception:
        return 0.0

out = {"token": P["token"]}
try:
    if P["shape"] == "shopping":
        rows = []
        for a, b in P["windows"]:
            rows.extend(window_rows(a, b))
        payload = []
        sums = {"n": 0, "impressions": 0, "clicks": 0, "cost_micros": 0, "conversions": 0.0, "conversions_value": 0.0}
        for r in rows:
            s = r.get("segments") or {}
            m = r.get("metrics") or {}
            row = [
                str(pick(s, "date")),
                str(pick(s, "productItemId", "product_item_id") or ""),
                int(num(pick(m, "impressions"))),
                int(num(pick(m, "clicks"))),
                int(num(pick(m, "costMicros", "cost_micros"))),
                num(pick(m, "conversions")),
                num(pick(m, "conversionsValue", "conversions_value")),
            ]
            payload.append(row)
            sums["n"] += 1
            sums["impressions"] += row[2]; sums["clicks"] += row[3]; sums["cost_micros"] += row[4]
            sums["conversions"] += row[5]; sums["conversions_value"] += row[6]
        out["sums"] = sums
        check = {}
        for r in gaql(P["check_query"]):
            s = r.get("segments") or {}
            m = r.get("metrics") or {}
            day = str(pick(s, "date"))
            t = check.setdefault(day, {"impressions": 0, "clicks": 0, "cost_micros": 0, "conversions": 0.0, "conversions_value": 0.0})
            t["impressions"] += int(num(pick(m, "impressions"))); t["clicks"] += int(num(pick(m, "clicks")))
            t["cost_micros"] += int(num(pick(m, "costMicros", "cost_micros")))
            t["conversions"] += num(pick(m, "conversions")); t["conversions_value"] += num(pick(m, "conversionsValue", "conversions_value"))
        out["check"] = check
    else:
        rows = gaql(P["query"])
        payload = json.loads(json.dumps(rows, default=lambda o: dict(o)))
        out["sums"] = {"n": len(payload)}
    blob = base64.b64encode(gzip.compress(json.dumps(payload, separators=(",", ":")).encode(), 9)).decode()
    out["tool_calls"] = CALLS[0]
    out["length"] = len(blob)
    out["sha256"] = __import__("hashlib").sha256(blob.encode()).hexdigest()
    if len(blob) > P["inline"]:
        with open(P["path"], "w") as f:
            f.write(blob)
    out["head"] = blob[:P["inline"]]
except Exception as e:
    out["error"] = str(e)[:500]
    out["tool_calls"] = CALLS[0]
print("MOAR<" + json.dumps(out, separators=(",", ":")) + ">MOAR")
`;
}

function chunkCode(path, start, size, last) {
  const p64 = Buffer.from(JSON.stringify({ path, start, size, last })).toString('base64');
  return `
import json, base64, os
P_B64 = "${p64}"
P = json.loads(base64.b64decode(P_B64).decode())
with open(P["path"]) as f:
    part = f.read()[P["start"]:P["start"] + P["size"]]
if P["last"]:
    try:
        os.remove(P["path"])
    except Exception:
        pass
print("MOAR<" + part + ">MOAR")
`;
}

// Runs one GAQL pull through the workbench and returns { payload, summary }.
async function pull(params, { fetchImpl, stats }) {
  const token = crypto.randomBytes(8).toString('hex');
  const full = { ...params, token, path: `/tmp/moar-ads-${token}.b64`, inline: INLINE };
  const summary = JSON.parse(await workbench(mainCode(full), { fetchImpl, stats }));
  if (stats) stats.tool_calls = (stats.tool_calls || 0) + Number(summary.tool_calls || 0);
  if (summary.error) throw mcpError(mapGoogleError(summary.error), 'GAQL');
  let blob = summary.head || '';
  while (blob.length < summary.length) {
    const size = Math.min(CHUNK, summary.length - blob.length);
    const last = blob.length + size >= summary.length;
    const part = await workbench(chunkCode(full.path, blob.length, size, last), { fetchImpl, stats });
    if (part.length !== size) throw mcpError(`Ads pull incomplete: a chunk came back with ${part.length} of ${size} characters.`, 'INCOMPLETE');
    blob += part;
  }
  if (blob.length !== summary.length) throw mcpError(`Ads pull incomplete: got ${blob.length} of ${summary.length} characters.`, 'INCOMPLETE');
  const sha = crypto.createHash('sha256').update(blob).digest('hex');
  if (summary.sha256 && sha !== summary.sha256) throw mcpError('Ads pull corrupted in transfer (checksum mismatch).', 'INCOMPLETE');
  const payload = JSON.parse(zlib.gunzipSync(Buffer.from(blob, 'base64')).toString('utf8'));
  if (payload.length !== summary.sums?.n) throw mcpError(`Ads pull incomplete: ${payload.length} of ${summary.sums?.n} rows.`, 'INCOMPLETE');
  return { payload, summary };
}

function mapGoogleError(text) {
  const explained = explainGoogleAdsError(text);
  return explained.message;
}

// Generic GAQL read (small queries: customer, campaigns, setup checks). Full row objects.
function pullAccountParams(account, extra = {}) {
  if (!composioGoogleAdsAccount(account.composio_googleads_account || null, account.store_slug || null)) {
    throw mcpError(NOT_CONFIGURED_CONNECTION, 'not_configured');
  }
  const params = {
    ...extra,
    customer_id: String(account.customer_id || extra.customer_id || ''),
    account: composioGoogleAdsAccount(account.composio_googleads_account || null, account.store_slug),
  };
  const login = digits(account.login_customer_id);
  if (login) params.login_customer_id = login;
  return params;
}

export async function mcpSearch(query, account, { fetchImpl = fetch, stats } = {}) {
  const { payload } = await pull(pullAccountParams(account, { shape: 'rows', query }), { fetchImpl, stats });
  return payload;
}

// No impressions>0 filter: Google can report clicks or cost with 0 impressions
// (a delayed click or adjustment). That row is in the un-segmented account
// total, so dropping it made sync abort. GAQL also rejects parentheses in
// WHERE, so we cannot write an OR activity filter; both queries just use the
// date range, which already returns only rows with some activity.
export function shoppingRangeQuery(from, to) {
  return 'SELECT segments.date, segments.product_item_id, metrics.cost_micros, metrics.clicks, '
    + 'metrics.impressions, metrics.conversions, metrics.conversions_value '
    + 'FROM shopping_performance_view '
    + `WHERE segments.date BETWEEN '${from}' AND '${to}'`;
}

export function shoppingCheckQuery(from, to) {
  return 'SELECT segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions, '
    + 'metrics.conversions, metrics.conversions_value '
    + 'FROM shopping_performance_view '
    + `WHERE segments.date BETWEEN '${from}' AND '${to}'`;
}

// [[from, to], ...] covering the dates in runs of `size` days.
export function windowsOf(dates, size) {
  const out = [];
  for (let i = 0; i < dates.length; i += size) {
    const part = dates.slice(i, i + size);
    out.push([part[0], part[part.length - 1]]);
  }
  return out;
}

const EPS = 0.005;

// Compares the reassembled rows against (a) the sandbox's own sums and (b) the
// un-segmented daily totals. Cost and clicks must match exactly; impressions may
// trail the total by a hair (Google drops some zero-click impressions from the
// item breakdown), up to ADS_IMPRESSION_TOLERANCE (default 0.1%).
export function verifyShopping(byDate, summary, dates) {
  const own = { n: 0, impressions: 0, clicks: 0, cost_micros: 0, conversions: 0, conversions_value: 0 };
  for (const rows of byDate.values()) {
    for (const row of rows) {
      own.n += 1; own.impressions += row.impressions; own.clicks += row.clicks; own.cost_micros += row.cost_micros;
      own.conversions += row.conversions; own.conversions_value += row.conversions_value;
    }
  }
  const s = summary.sums || {};
  for (const key of ['n', 'impressions', 'clicks', 'cost_micros']) {
    if (own[key] !== s[key]) throw mcpError(`Ads pull incomplete: ${key} ${own[key]} vs ${s[key]} in the sandbox.`, 'INCOMPLETE');
  }
  for (const key of ['conversions', 'conversions_value']) {
    if (Math.abs(own[key] - s[key]) > EPS) throw mcpError(`Ads pull incomplete: ${key} ${own[key]} vs ${s[key]} in the sandbox.`, 'INCOMPLETE');
  }
  const tolerance = Number(process.env.ADS_IMPRESSION_TOLERANCE ?? 0.001);
  const report = [];
  for (const date of dates) {
    const rows = byDate.get(date) || [];
    const got = rows.reduce((acc, row) => {
      acc.cost_micros += row.cost_micros; acc.clicks += row.clicks; acc.impressions += row.impressions;
      acc.conversions_value += row.conversions_value; return acc;
    }, { cost_micros: 0, clicks: 0, impressions: 0, conversions_value: 0 });
    const want = summary.check?.[date] || { cost_micros: 0, clicks: 0, impressions: 0, conversions_value: 0 };
    const problems = [];
    if (got.cost_micros !== want.cost_micros) problems.push(`cost ${got.cost_micros / 1e6} vs ${want.cost_micros / 1e6}`);
    if (got.clicks !== want.clicks) problems.push(`clicks ${got.clicks} vs ${want.clicks}`);
    if (Math.abs(got.conversions_value - want.conversions_value) > EPS) problems.push(`conv value ${got.conversions_value} vs ${want.conversions_value}`);
    const gap = want.impressions - got.impressions;
    if (gap < 0 || gap > Math.max(5, want.impressions * tolerance)) problems.push(`impressions ${got.impressions} vs ${want.impressions}`);
    if (problems.length) throw mcpError(`Ads pull for ${date} doesn't match the account total: ${problems.join(', ')}.`, 'INCOMPLETE');
    report.push({ date, rows: rows.length, impressions_gap: gap });
  }
  return report;
}

// Every day in [from, to] -> rows shaped like parseGaqlRow (title '' — titles come from Shopify).
export async function mcpShoppingDays(account, dates, { fetchImpl = fetch, stats } = {}) {
  const from = dates[0];
  const to = dates[dates.length - 1];
  const { payload, summary } = await pull({
    shape: 'shopping',
    query: shoppingRangeQuery('__FROM__', '__TO__'),
    windows: windowsOf(dates, Number(process.env.ADS_MCP_WINDOW_DAYS) || 7),
    check_query: shoppingCheckQuery(from, to),
    ...pullAccountParams(account),
  }, { fetchImpl, stats });
  const byDate = new Map(dates.map((date) => [date, []]));
  for (const [date, item, impressions, clicks, cost, conversions, value] of payload) {
    if (!byDate.has(date)) throw mcpError(`Ads pull returned a day outside the range: ${date}.`, 'INCOMPLETE');
    byDate.get(date).push({ item_id: item, title: '', impressions, clicks, cost_micros: cost, conversions, conversions_value: value });
  }
  const verified = verifyShopping(byDate, summary, dates);
  return { byDate, verified };
}
