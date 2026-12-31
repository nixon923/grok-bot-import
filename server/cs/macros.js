// Reply macros: canned text a human drops into the editor. Rendering fills
// {{vars}} from the ticket's facts and store; a missing value stays as the
// literal {{var}} so the UI can highlight it. Macros never send anything.
import { realItems } from './items.js';
import { localize, templateVars } from './prompts.js';
import { getCsStore } from './schema.js';

function nowIso() {
  return new Date().toISOString();
}

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

export function macroVars(ticket, store) {
  const facts = safeJson(ticket.order_facts_json) || ticket.facts || null;
  const action = safeJson(ticket.action_json) || ticket.action || null;
  const base = templateVars({ decision: { action }, facts: facts?.found === false ? null : facts, store });
  const firstName = facts?.customer_first_name || String(ticket.customer_name || '').trim().split(/\s+/)[0] || '';
  return {
    ...base,
    order_number: base.order_number || ticket.order_number || '',
    customer_first_name: firstName,
  };
}

// renderMacro(body, vars, locale) -> text. Unknown or empty values stay literal.
export function renderMacro(body, vars, locale) {
  return localize(String(body || ''), locale).replace(/\{\{(\w+)\}\}/g, (whole, key) => {
    const value = vars[key];
    return value === undefined || value === null || String(value) === '' ? whole : String(value);
  });
}

// Short WhatsApp-ready note for the supplier. Order number, items, tracking and the
// issue only: never a customer email, phone or address.
const NEEDS = {
  WISMO: 'confirm tracking and the latest scan',
  DELAY: 'confirm tracking and a delivery ETA',
  MISSING_ITEM: 'photo proof of what was packed and dispatched',
  WRONG_ITEM: 'photo proof of what was packed and a replacement ETA',
  DEFECT: 'a quality check on this batch and a replacement ETA',
  NAD: 'a quality check on this batch',
  SIZE_LABEL: 'confirm the size on the label vs the size ordered',
  CUSTOMS: 'confirm declared value and customs paperwork',
  FAILDEL: 'confirm tracking and the carrier contact',
};
const ISSUES = {
  WISMO: 'customer asking where the parcel is',
  DELAY: 'parcel is late',
  MISSING_ITEM: 'item missing from the parcel',
  WRONG_ITEM: 'wrong item received',
  DEFECT: 'item arrived damaged or faulty',
  NAD: 'item not as described',
  SIZE_LABEL: 'size label does not match the size ordered',
  CUSTOMS: 'parcel held at customs',
  FAILDEL: 'failed delivery',
  CANCEL: 'customer asked to cancel',
  RETURN_COM: 'customer wants to return',
  SIZE: 'size does not fit',
};

export function buildSupplierNote(facts, intent) {
  const lines = [];
  const order = facts?.order_number || '';
  lines.push(`Order ${order || '(no order matched)'}`);
  const items = realItems(facts).map((item) => `${item.qty || 1}x ${item.title}`).filter(Boolean);
  if (items.length) lines.push(`Items: ${items.join(', ')}`);
  if (facts?.tracking?.shipped_at) lines.push(`Shipped: ${String(facts.tracking.shipped_at).slice(0, 10)}`);
  if (facts?.tracking?.number) {
    const url = facts.tracking.url || `https://t.17track.net/en#nums=${facts.tracking.number}`;
    lines.push(`Tracking: ${facts.tracking.number} (${url})`);
  }
  lines.push(`Issue: ${ISSUES[intent] || String(intent || 'customer enquiry').toLowerCase()}`);
  lines.push(`Please: ${NEEDS[intent] || 'confirm tracking, photo proof of dispatch and a replacement ETA if needed'}`);
  return lines.join('\n');
}

function publicMacro(row) {
  return { id: row.id, store_slug: row.store_slug || null, title: row.title, body: row.body, sort: row.sort };
}

export function mountMacros(api, db) {
  api.get('/cs/macros', (req, res) => {
    let rows;
    let ticket = null;
    let store = null;
    if (req.query.ticket) {
      ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(req.query.ticket));
      if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
      store = getCsStore(db, ticket.store_slug);
      rows = db.prepare('SELECT * FROM cs_macros WHERE store_slug IS NULL OR store_slug = ? ORDER BY sort, id').all(ticket.store_slug);
    } else {
      rows = db.prepare('SELECT * FROM cs_macros ORDER BY sort, id').all();
    }
    const vars = ticket ? macroVars(ticket, store) : null;
    res.json({
      macros: rows.map((row) => ({
        ...publicMacro(row),
        ...(vars ? { rendered: renderMacro(row.body, vars, store?.locale) } : {}),
      })),
    });
  });

  function validate(body, { partial = false } = {}) {
    const out = {};
    if (!partial || body.title !== undefined) {
      const title = String(body.title || '').trim();
      if (!title) return { error: 'Title is required.' };
      out.title = title.slice(0, 120);
    }
    if (!partial || body.body !== undefined) {
      const text = String(body.body || '').trim();
      if (!text) return { error: 'Body is required.' };
      out.body = text.slice(0, 4000);
    }
    if (body.store_slug !== undefined) {
      const slug = body.store_slug ? String(body.store_slug) : null;
      if (slug && !getCsStore(db, slug)) return { error: 'Unknown store.' };
      out.store_slug = slug;
    }
    if (body.sort !== undefined) out.sort = Number(body.sort) || 0;
    return { value: out };
  }

  api.post('/cs/macros', (req, res) => {
    const { value, error } = validate(req.body || {});
    if (error) return res.status(400).json({ error });
    const now = nowIso();
    const id = db.prepare('INSERT INTO cs_macros (store_slug, title, body, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(value.store_slug ?? null, value.title, value.body, value.sort ?? 999, now, now).lastInsertRowid;
    res.json({ macro: publicMacro(db.prepare('SELECT * FROM cs_macros WHERE id = ?').get(id)) });
  });

  api.put('/cs/macros/:id', (req, res) => {
    const row = db.prepare('SELECT * FROM cs_macros WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Macro not found.' });
    const { value, error } = validate(req.body || {}, { partial: true });
    if (error) return res.status(400).json({ error });
    const next = { ...row, ...value };
    db.prepare('UPDATE cs_macros SET store_slug = ?, title = ?, body = ?, sort = ?, updated_at = ? WHERE id = ?')
      .run(next.store_slug ?? null, next.title, next.body, next.sort, nowIso(), row.id);
    res.json({ macro: publicMacro(db.prepare('SELECT * FROM cs_macros WHERE id = ?').get(row.id)) });
  });

  api.delete('/cs/macros/:id', (req, res) => {
    const result = db.prepare('DELETE FROM cs_macros WHERE id = ?').run(Number(req.params.id));
    if (!result.changes) return res.status(404).json({ error: 'Macro not found.' });
    res.json({ ok: true });
  });
}
