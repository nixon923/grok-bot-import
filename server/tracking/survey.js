// R97: Post-purchase "How did you hear about us?" survey.
//
// Fills the gap click tracking cannot see: TikTok / Instagram in-app browsers, influencers,
// podcasts, word of mouth. The link goes in the Shopify order confirmation email (or any
// post-purchase email). Each link is signed per store and order, so no one can answer for
// an order they don't have the link to.
//
// Liquid has a built-in hmac_sha256 filter, so the email template can sign the link
// itself: sig = HMAC-SHA256(survey_secret, "<slug>:<order id>") as hex.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SURVEY_OPTIONS = [
  { id: 'meta', label: 'Facebook or Instagram', channel: 'meta' },
  { id: 'google', label: 'Google search or Shopping', channel: 'google' },
  { id: 'tiktok', label: 'TikTok', channel: 'tiktok' },
  { id: 'youtube', label: 'YouTube', channel: 'google' },
  { id: 'pinterest', label: 'Pinterest', channel: 'pinterest' },
  { id: 'influencer', label: 'Influencer or creator', channel: 'influencer' },
  { id: 'friend', label: 'Friend or family', channel: 'word_of_mouth' },
  { id: 'email', label: 'Email or text from us', channel: 'email' },
  { id: 'returning', label: "I've bought before", channel: 'returning' },
  { id: 'other', label: 'Other', channel: 'other' },
];
const OPTION_BY_ID = new Map(SURVEY_OPTIONS.map((o) => [o.id, o]));

export function baseUrl() {
  return (process.env.TRACKING_BASE_URL || 'https://moarbrands.com').replace(/\/$/, '');
}

// ── Config + secret ─────────────────────────────────────────────────────────

/** Per-store survey config; creates the signing secret on first use. */
export function getSurveyConfig(db, slug) {
  const row = db.prepare('SELECT survey_enabled, survey_secret FROM tracking_config WHERE store_slug = ?').get(slug);
  if (!row) return null;
  let secret = row.survey_secret || '';
  if (!secret) {
    secret = randomBytes(24).toString('hex');
    db.prepare("UPDATE tracking_config SET survey_secret = ? WHERE store_slug = ? AND survey_secret = ''").run(secret, slug);
    secret = db.prepare('SELECT survey_secret FROM tracking_config WHERE store_slug = ?').get(slug)?.survey_secret || secret;
  }
  return { enabled: !!row.survey_enabled, secret };
}

export function setSurveyEnabled(db, slug, enabled) {
  const r = db.prepare('UPDATE tracking_config SET survey_enabled = ? WHERE store_slug = ?').run(enabled ? 1 : 0, slug);
  return Number(r?.changes || 0) > 0;
}

// ── Signing ─────────────────────────────────────────────────────────────────

export function cleanOrderId(v) {
  return String(v ?? '').replace(/\D/g, '').slice(0, 30);
}

export function surveySignature(secret, slug, orderId) {
  return createHmac('sha256', String(secret)).update(`${slug}:${cleanOrderId(orderId)}`).digest('hex');
}

export function verifySurveySignature(secret, slug, orderId, sig) {
  if (!secret || !cleanOrderId(orderId)) return false;
  const expected = Buffer.from(surveySignature(secret, slug, orderId), 'utf8');
  const given = Buffer.from(String(sig || '').toLowerCase(), 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function surveyLink(secret, slug, orderId) {
  const id = cleanOrderId(orderId);
  return `${baseUrl()}/survey/${encodeURIComponent(slug)}/${id}/${surveySignature(secret, slug, id)}`;
}

/** Liquid for the Shopify order confirmation email (signs the link in the template). */
export function surveyLiquidSnippet(secret, slug) {
  const base = baseUrl();
  return [
    `{% comment %} MOAR survey (R97): paste into Settings > Notifications > Order confirmation {% endcomment %}`,
    `{% assign moar_order_id = order.id | default: id %}`,
    `{% assign moar_survey_sig = '${slug}:' | append: moar_order_id | hmac_sha256: '${secret}' %}`,
    `<p style="text-align:center;margin:24px 0;">`,
    `  <a href="${base}/survey/${slug}/{{ moar_order_id }}/{{ moar_survey_sig }}" style="color:#111;font-weight:600;">`,
    `    Quick question: how did you hear about us?`,
    `  </a>`,
    `</p>`,
  ].join('\n');
}

// ── Responses ───────────────────────────────────────────────────────────────

/** Save (or change) one order's answer. Returns the stored row or null for a bad answer. */
export function saveSurveyResponse(db, slug, orderId, { answer, detail } = {}) {
  const option = OPTION_BY_ID.get(String(answer || '').trim());
  const id = cleanOrderId(orderId);
  if (!option || !id) return null;
  const cleanDetail = String(detail || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tracking_survey_responses (store_slug, order_id, answer, channel, detail, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(store_slug, order_id) DO UPDATE SET
       answer = excluded.answer, channel = excluded.channel, detail = excluded.detail, updated_at = excluded.updated_at`,
  ).run(slug, id, option.id, option.channel, cleanDetail, now, now);
  return { order_id: id, answer: option.id, channel: option.channel, detail: cleanDetail };
}

/**
 * Survey report for orders placed in [sinceMs, untilMs).
 * - answers: count per answer
 * - response_rate: answered / tracked orders
 * - recovered: orders the tracker saw as direct / organic that the survey gives a source
 * - vs_tracked: survey answer × last-paid channel (how often they agree)
 */
export function surveyReport(db, slug, sinceMs, untilMs = Date.now()) {
  const rows = db.prepare(
    `SELECT a.order_id, a.last_paid_channel, a.last_click_channel, a.value,
            s.answer, s.channel AS survey_channel
     FROM tracking_order_attribution a
     LEFT JOIN tracking_survey_responses s ON s.store_slug = a.store_slug AND s.order_id = a.order_id
     WHERE a.store_slug = ? AND a.order_ts >= ? AND a.order_ts < ?`,
  ).all(slug, sinceMs, untilMs);

  const answers = {};
  for (const o of SURVEY_OPTIONS) answers[o.id] = 0;
  let answered = 0;
  let recovered = 0;
  let recoveredDirect = 0;
  let agree = 0;
  let comparable = 0;
  const recoveredBy = {};
  for (const r of rows) {
    if (!r.answer) continue;
    answered++;
    answers[r.answer] = (answers[r.answer] || 0) + 1;
    const tracked = r.last_paid_channel || 'direct';
    if ((tracked === 'direct' || tracked === 'organic') && !['returning', 'other'].includes(r.answer)) {
      recovered++;
      if (tracked === 'direct') recoveredDirect++;
      recoveredBy[r.survey_channel] = (recoveredBy[r.survey_channel] || 0) + 1;
    }
    if (tracked !== 'direct' && tracked !== 'organic' && tracked !== 'shop_app' && tracked !== 'other') {
      comparable++;
      if (r.survey_channel === tracked) agree++;
    }
  }
  return {
    orders: rows.length,
    answered,
    response_rate_pct: rows.length ? Math.round((answered / rows.length) * 1000) / 10 : 0,
    answers,
    recovered,
    recovered_direct: recoveredDirect,
    recovered_by_channel: recoveredBy,
    agreement_pct: comparable ? Math.round((agree / comparable) * 1000) / 10 : null,
    options: SURVEY_OPTIONS.map(({ id, label }) => ({ id, label })),
  };
}

// ── Public page ─────────────────────────────────────────────────────────────

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Self-contained, mobile-first page. No external assets, no tracking. */
export function renderSurveyPage({ storeName = '', postUrl = '', answered = '' } = {}) {
  const buttons = SURVEY_OPTIONS.map((o) => (
    `<button type="button" data-a="${esc(o.id)}"${answered === o.id ? ' class="on"' : ''}>${esc(o.label)}</button>`
  )).join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(storeName || 'Thank you')}</title>
<style>
  *{box-sizing:border-box} body{margin:0;font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#fafafa;color:#111}
  main{max-width:420px;margin:0 auto;padding:40px 20px}
  h1{font-size:20px;margin:0 0 6px} p{color:#555;margin:0 0 20px;font-size:14px}
  .opts{display:grid;gap:8px} button{font:inherit;padding:14px 16px;border:1px solid #ddd;border-radius:10px;background:#fff;text-align:left;cursor:pointer}
  button.on{border-color:#111;background:#111;color:#fff}
  input{font:inherit;width:100%;padding:12px;border:1px solid #ddd;border-radius:10px;margin-top:10px;display:none}
  #send{display:none;margin-top:10px;background:#111;color:#fff;text-align:center}
  #done{display:none;text-align:center;padding:40px 0} .err{color:#c00;font-size:13px;margin-top:10px}
</style></head>
<body><main>
<div id="form">
  <h1>How did you hear about ${esc(storeName || 'us')}?</h1>
  <p>One tap. It really helps us.</p>
  <div class="opts">
${buttons}
  </div>
  <input id="detail" maxlength="200" placeholder="Tell us more (optional)">
  <button type="button" id="send">Send</button>
  <div class="err" id="err"></div>
</div>
<div id="done"><h1>Thank you!</h1><p>Your answer was saved.</p></div>
<script>
(function(){
  var url = ${JSON.stringify(postUrl)};
  var picked = '';
  var detail = document.getElementById('detail');
  var send = document.getElementById('send');
  function post(){
    var x = new XMLHttpRequest();
    x.open('POST', url); x.setRequestHeader('Content-Type','application/json');
    x.onload = function(){
      if (x.status >= 200 && x.status < 300) { document.getElementById('form').style.display='none'; document.getElementById('done').style.display='block'; }
      else document.getElementById('err').textContent = 'Could not save. Please try again.';
    };
    x.onerror = function(){ document.getElementById('err').textContent = 'Could not save. Please try again.'; };
    x.send(JSON.stringify({ answer: picked, detail: detail.value }));
  }
  var btns = document.querySelectorAll('.opts button');
  for (var i = 0; i < btns.length; i++) btns[i].addEventListener('click', function(){
    picked = this.getAttribute('data-a');
    for (var j = 0; j < btns.length; j++) btns[j].className = btns[j] === this ? 'on' : '';
    if (picked === 'other' || picked === 'influencer') { detail.style.display='block'; send.style.display='block'; detail.focus(); }
    else post();
  });
  send.addEventListener('click', post);
})();
</script>
</main></body></html>`;
}
