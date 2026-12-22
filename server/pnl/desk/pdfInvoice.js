// R108: read supplier invoice PDFs. WinWin Fulfillment sends one PDF per
// store per day (Settlement List + Invoice summary). pdf.js gives positioned
// text; we rebuild table rows by y and read each order line.
import { parseInvoiceText } from './invoices.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Positioned text → lines ([{page, y, text, items}]) top to bottom. */
export async function pdfLines(buf) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []));
  const doc = await getDocument({ data, disableFontFace: true, isEvalSupported: false, useSystemFonts: false, verbosity: 0 }).promise;
  const out = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const rows = [];
      for (const it of tc.items) {
        const s = String(it.str || '');
        if (!s.trim()) continue;
        const x = it.transform[4];
        const y = it.transform[5];
        let row = rows.find((r) => Math.abs(r.y - y) <= 1.5);
        if (!row) { row = { page: p, y, items: [] }; rows.push(row); }
        row.items.push({ x, s, w: it.width || 0 });
      }
      rows.sort((a, b) => b.y - a.y);
      for (const r of rows) {
        r.items.sort((a, b) => a.x - b.x);
        // Join glyph runs: no space when the next run starts where this one ends.
        let text = '';
        let end = null;
        for (const it of r.items) {
          if (end != null && it.x - end > 0.6) text += ' ';
          text += it.s;
          end = it.x + it.w;
        }
        out.push({ page: p, y: r.y, text: text.replace(/\s+/g, ' ').trim(), items: r.items });
      }
    }
  } finally {
    try { await doc.destroy(); } catch { /* ignore */ }
  }
  return out;
}

const field = (text, label) => {
  const m = text.match(new RegExp(`${label}\\s*[:#]?\\s*([A-Za-z0-9\\-_/]+)`, 'i'));
  return m ? m[1] : '';
};

/**
 * Pure: WinWin Settlement List lines → invoice.
 * Order line: "<shopify id> <REF> <YYYY-MM-DD> <product…> <qty> <destination…> <sourcing> <fee> <unit> (n pcs) <net fee> <duty> <total>"
 */
export function parseWinWin(lines) {
  const all = lines.map((l) => l.text).join('\n');
  if (!/WIN-?WIN|SETTLEMENT LIST/i.test(all)) return null;
  const ref = field(all, 'Invoice No');
  const invoiceDate = (all.match(/Invoice Date\s*(20\d{2}-\d{2}-\d{2})/i) || [])[1] || '';
  const currency = (field(all, 'Currency') || 'USD').toUpperCase().slice(0, 3);
  const storeLabel = field(all, 'Store Name');
  const out = [];
  for (const l of lines) {
    const m = l.text.match(/^(\d{8,})\s+#?([A-Za-z]{1,6}\d{3,7})\s+(20\d{2}-\d{2}-\d{2})\s*(.*)$/);
    if (!m) continue;
    const rest = m[4];
    const nums = [...rest.replace(/\(\s*\d+\s*pcs\s*\)/gi, ' ').matchAll(/(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g)].map((x) => Number(x[0]));
    const money = [...rest.matchAll(/(?<![\w.])-?\d+\.\d{1,2}(?![\w.])/g)].map((x) => Number(x[0]));
    if (money.length < 3) continue;
    const total = money[money.length - 1];
    const duty = money[money.length - 2];
    const netFee = money[money.length - 3];
    const productCost = money[0];
    const qtyM = rest.match(/\((\d+)\s*pcs\)/i);
    const qty = qtyM ? Number(qtyM[1]) : (nums.find((n) => Number.isInteger(n) && n > 0 && n < 100) || 1);
    const product = rest.split(/\s\d+\s/)[0].trim().slice(0, 120);
    out.push({
      order_id: m[1], order_name: `#${m[2].toUpperCase()}`, date: m[3], shipped_on: m[3], product, qty,
      product_cost: r2(productCost), service_fee: r2(netFee), duty: r2(duty), amount: r2(total),
    });
  }
  const totalM = all.match(/Total Amount Due\s*[$£€]?\s*([\d,]+(?:\.\d{1,2})?)/i);
  const total = totalM ? Number(totalM[1].replace(/,/g, '')) : null;
  const sum = r2(out.reduce((s, l) => s + l.amount, 0));
  return { supplier: 'WinWin', ref, invoice_date: invoiceDate, currency, store_label: storeLabel, lines: out, sum, total, skipped: 0 };
}

/** Read any supplier PDF: WinWin layout first, then the generic "order + amount per line" reader. */
export async function readInvoicePdf(buf, { prefix = '' } = {}) {
  let lines;
  try { lines = await pdfLines(buf); } catch (err) { return { readable: false, error: String(err?.message || err).slice(0, 160), lines: [] }; }
  const text = lines.map((l) => l.text).join('\n');
  if (!text.trim()) return { readable: false, text: '', lines: [] };
  const ww = parseWinWin(lines);
  if (ww && ww.lines.length) return { readable: true, format: 'winwin', text, ...ww };
  const generic = parseInvoiceText(text, { prefix });
  return { readable: true, format: 'generic', text, supplier: '', ref: '', ...generic };
}
