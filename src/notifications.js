// Pure notification builder. Real API bodies only; never throws on missing fields.
import { fmtMoney, roasTone } from './ads/format.js';

const SEV = { bad: 0, warn: 1, info: 2 };
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const plural = (c, one, many) => (c === 1 ? one : many);

function ago(iso) {
  if (!iso) return 'unknown';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return 'unknown';
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function add(out, item) { out.push({ fp: item.title + '|' + item.detail, ...item }); }

// Google campaign moves worth acting on (ROAS rule book). Hold / Wait / No data stay quiet.
const MOVE_SEV = { hard_cut: 'bad', trim: 'warn', double: 'info', scale_hard: 'info', scale_steady: 'info' };
const MOVE_RANK = ['hard_cut', 'trim', 'double', 'scale_hard', 'scale_steady'];
const MOVE_WORD = { hard_cut: 'cut', trim: 'trim', double: 'double', scale_hard: 'scale hard', scale_steady: 'scale' };

export function buildNotifications({ cs = null, command = null, tracking = null, home = null } = {}) {
  const out = [];
  try {
    for (const s of Array.isArray(home?.stores) ? home.stores : []) {
      const act = (Array.isArray(s?.campaigns) ? s.campaigns : []).filter((c) => MOVE_SEV[c?.move?.id]);
      if (!act.length) continue;
      const worst = MOVE_RANK.find((k) => act.some((c) => c.move.id === k));
      const counts = MOVE_RANK.filter((k) => act.some((c) => c.move.id === k)).map((k) => `${act.filter((c) => c.move.id === k).length} ${MOVE_WORD[k]}`);
      const day = s.range?.to || '';
      add(out, {
        id: `budget:${s.slug}`, sev: MOVE_SEV[worst], group: 'Budget',
        title: `${s.name || s.slug}: ${act.length} ${plural(act.length, 'campaign', 'campaigns')} to change`,
        detail: counts.join(' · '), href: '#command', fp: `budget:${day}:${act.map((c) => `${c.id}=${c.move.id}`).sort().join(',')}`,
      });
    }
  } catch { /* ignore */ }
  try {
    if (cs && typeof cs === 'object') {
      const mock = cs.mock ? ' (mock mode)' : '';
      const all = cs.counts?._all || {};
      const overdue = n(cs.overdue);
      if (overdue > 0) add(out, { id: 'cs:overdue', sev: 'bad', group: 'Support', title: `${overdue} support ${plural(overdue, 'ticket', 'tickets')} overdue`, detail: `Past reply deadline${mock}`, href: '#support', fp: `overdue:${overdue}` });
      const qa = n(all.qa_hold);
      if (qa > 0) add(out, { id: 'cs:qa_hold', sev: 'warn', group: 'Support', title: `${qa} ${plural(qa, 'ticket', 'tickets')} held for QA`, detail: `Waiting on a QA decision${mock}`, href: '#support', fp: `qa:${qa}` });
      const esc = n(all.escalated);
      if (esc > 0) add(out, { id: 'cs:escalated', sev: 'warn', group: 'Support', title: `${esc} escalated ${plural(esc, 'ticket', 'tickets')}`, detail: `Needs a human owner${mock}`, href: '#support', fp: `esc:${esc}` });
      const rev = n(cs.needs_review);
      if (rev > 0) add(out, { id: 'cs:review', sev: 'info', group: 'Support', title: `${rev} ${plural(rev, 'draft', 'drafts')} need review`, detail: `Drafted replies waiting for approval${mock}`, href: '#support', fp: `review:${rev}` });
      const rdy = n(cs.ready_to_send);
      if (rdy > 0) add(out, { id: 'cs:ready', sev: 'info', group: 'Support', title: `${rdy} approved ${plural(rdy, 'reply', 'replies')} ready to send`, detail: `Approved, not yet sent${mock}`, href: '#support', fp: `ready:${rdy}` });
    }
  } catch { /* ignore */ }

  const names = {};
  try {
    const cmd = command && typeof command === 'object' ? command : null;
    const stores = Array.isArray(cmd?.stores) ? cmd.stores : [];
    for (const s of stores) {
      if (!s || !s.slug) continue;
      names[s.slug] = s.name || s.slug;
      if (s.error) {
        add(out, { id: `sync:${s.slug}:summary`, sev: 'bad', group: 'Sync', title: `${s.slug}: summary failed`, detail: String(s.error), href: '#command', fp: `summary:${s.error}` });
        continue;
      }
      const name = s.name || s.slug;
      const st = s.sync?.status;
      if (st === 'error') {
        const failing = (s.sync.jobs || []).filter((j) => j?.status === 'error').map((j) => `${j.job}: ${j.detail || 'error'}`).join('; ');
        add(out, { id: `sync:${s.slug}:error`, sev: 'bad', group: 'Sync', title: `${name}: data sync failing`, detail: failing || 'A sync job reported an error', href: '#command', fp: `error:${failing}` });
      } else if (st === 'stale') {
        add(out, { id: `sync:${s.slug}:stale`, sev: 'warn', group: 'Sync', title: `${name}: data sync stale`, detail: `last ran ${ago(s.sync.last_ran_at)}`, href: '#command', fp: `stale:${s.sync.last_ran_at || ''}` });
      }
      const cb = n(s.totals?.native?.chargebacks);
      if (cb > 0) {
        add(out, { id: `cb:${s.slug}`, sev: 'bad', group: 'Money', title: `${name}: chargeback(s) today`, detail: `${fmtMoney(cb, s.currency)} + fees ${fmtMoney(n(s.totals.native.chargeback_fees), s.currency)}`, href: '#command', fp: `cb:${cb}` });
      }
      for (const [ch, label] of [['google', 'Google'], ['meta', 'Meta']]) {
        const w = s.momentum?.native?.[ch]?.d3;
        if (w && n(w.spend) > 0 && w.roas != null && roasTone(w.roas) === 'red') {
          add(out, { id: `roas:${s.slug}:${ch}`, sev: 'warn', group: 'Ads', title: `${name}: ${label} server ROAS ${Number(w.roas).toFixed(2)} (3d)`, detail: `spend ${fmtMoney(w.spend, s.currency)} · value ${fmtMoney(n(w.value), s.currency)}`, href: '#attribution', fp: `roas:${Number(w.roas).toFixed(2)}` });
        }
      }
    }
    for (const w of Array.isArray(cmd?.warnings) ? cmd.warnings : []) {
      if (typeof w !== 'string') continue;
      const i = w.lastIndexOf(':');
      const slug = i >= 0 ? w.slice(0, i) : '';
      const code = i >= 0 ? w.slice(i + 1) : w;
      if (code === 'google_ads_error') add(out, { id: `ads:${slug}:google_ads_error`, sev: 'warn', group: 'Ads', title: `${slug}: Google Ads data unavailable`, detail: 'Google Ads source returned an error', href: '#command', fp: 'gads' });
      else if (code === 'usd_fx_missing') add(out, { id: `fx:${slug}`, sev: 'warn', group: 'Money', title: `${slug}: USD rate missing`, detail: 'Store is excluded from All stores totals', href: '#command', fp: 'fx' });
    }
  } catch { /* ignore */ }

  try {
    if (tracking && typeof tracking === 'object') {
      for (const [slug, body] of Object.entries(tracking)) {
        for (const a of Array.isArray(body?.alerts) ? body.alerts : []) {
          if (a?.state !== 'warn') continue;
          add(out, { id: `track:${slug}:${a.id}`, sev: 'warn', group: 'Tracking', title: `${names[slug] || slug}: ${a.label}`, detail: String(a.detail || ''), href: '#tracking', fp: `${a.label}|${a.detail}` });
        }
      }
    }
  } catch { /* ignore */ }

  return out.sort((a, b) => (SEV[a.sev] - SEV[b.sev]) || a.group.localeCompare(b.group) || a.title.localeCompare(b.title));
}

export function unreadIds(items, seen) {
  const s = seen || {};
  return (items || []).filter((i) => s[i.id] !== i.fp).map((i) => i.id);
}

export function markSeen(items, seen) {
  void seen;
  const next = {};
  for (const i of items || []) next[i.id] = i.fp;
  return next;
}
