import { fmtConv, fmtCtr, fmtDay, fmtInt, fmtMoney, fmtPriceRange, fmtRoas, roasTone } from './format.js';

// Two-line money: ads currency on top, store currency muted in parentheses.
function Money({ ads, store, currencies, dash }) {
  if (dash || ads == null) return <span className="ads-dash">—</span>;
  return (
    <span className="ads-money">
      <b>{fmtMoney(ads, currencies.ads)}</b>
      <i>({fmtMoney(store, currencies.store)})</i>
    </span>
  );
}

function Roas({ value, thresholds }) {
  const tone = roasTone(value, thresholds);
  if (!tone) return <span className="ads-dash">—</span>;
  return <span className={`ads-roas ${tone}`}>{fmtRoas(value)}</span>;
}

export function StatusPill({ status }) {
  const text = status === 'ACTIVE' ? 'Active'
    : status === 'DRAFT' ? 'Draft'
    : status === 'ARCHIVED' ? 'Archived'
    : status === 'UNKNOWN' ? 'Unlisted' : status;
  const tone = status === 'ACTIVE' ? 'active' : status === 'DRAFT' ? 'draft' : 'neutral';
  return <span className={`ads-status ${tone}`}>{text}</span>;
}

export function ExclToggle({ row, onToggle }) {
  return (
    <button
      type="button"
      className={`ads-excl ${row.excluded ? 'on' : ''}`}
      aria-label={row.excluded ? 'Excluded from ads' : 'In ads'}
      title={row.excluded ? 'Excluded' : 'In ads'}
      onClick={() => onToggle?.(row)}
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M4.3 11.7 11.7 4.3" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </button>
  );
}

// [key, label, sortKey, kind]
const BASE_COLS = [
  ['status', 'Status', 'status'],
  ['excl', 'Excl', null],
  ['price', 'Price', 'price'],
  ['compare', 'Compare', null],
  ['cost', 'Cost', 'spend'],
  ['conv', 'Conv', 'conv'],
  ['qty', 'Qty', 'qty'],
  ['cv', 'CV', 'cv'],
  ['refunds', 'Refunds', 'refunds'],
  ['clicks', 'Clicks', 'clicks'],
  ['ctr', 'CTR', 'ctr'],
  ['cpc', 'CPC', 'cpc'],
  ['cpa', 'CPA', 'cpa'],
];
const WINDOW_COLS = (w) => [
  [`roas_${w}`, 'ROAS', `roas_${w}`],
  [`cost_${w}`, '$', `cost_${w}`],
  [`cv_${w}`, 'CV', `cv_${w}`],
  [`impr_${w}`, 'Impr', `impr_${w}`],
];

export function AdsTable({ rows, currencies, thresholds, sort, dir, onSort, picked, onPick, onPickAll, onToggleExcluded }) {
  const cols = [...BASE_COLS, ...WINDOW_COLS('d7'), ...WINDOW_COLS('d14'), ...WINDOW_COLS('d30'), ['published', 'Published', 'published']];
  const allPicked = rows.length > 0 && rows.every((row) => picked.has(row.product_id));

  function header([key, label, sortKey]) {
    const active = sortKey && sort === sortKey;
    return (
      <th key={key} className={sortKey ? 'sortable' : ''} onClick={sortKey ? () => onSort(sortKey) : undefined} aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}>
        {label}{active ? <b> {dir === 'asc' ? '▴' : '▾'}</b> : null}
      </th>
    );
  }

  function cell(row, key) {
    const r = row.range;
    switch (key) {
      case 'status': return <StatusPill status={row.status} />;
      case 'excl': return <ExclToggle row={row} onToggle={onToggleExcluded} />;
      case 'price': return fmtPriceRange(row.price_min, row.price_max, currencies.store);
      case 'compare': return fmtPriceRange(row.compare_min, row.compare_max, currencies.store);
      case 'cost': return <Money ads={r.cost_ads} store={r.cost_store} currencies={currencies} dash={!r.cost_ads} />;
      case 'conv': return fmtConv(r.conv);
      case 'qty': return fmtInt(r.qty);
      case 'cv': return <Money ads={r.cv_ads} store={r.cv_store} currencies={currencies} dash={!r.cv_store} />;
      case 'refunds': return <Money ads={r.refunds_ads} store={r.refunds_store} currencies={currencies} dash={!r.refunds_store} />;
      case 'clicks': return fmtInt(r.clicks);
      case 'ctr': return fmtCtr(r.ctr);
      case 'cpc': return <Money ads={r.cpc_ads} store={r.cpc_store} currencies={currencies} dash={r.cpc_ads == null} />;
      case 'cpa': return <Money ads={r.cpa_ads} store={r.cpa_store} currencies={currencies} dash={r.cpa_ads == null} />;
      case 'published': return fmtDay(row.published_at);
      default: {
        const [metric, w] = [key.replace(/_d\d+$/, ''), key.match(/d\d+$/)?.[0]];
        const block = row[w];
        if (metric === 'roas') return <Roas value={block.roas} thresholds={thresholds} />;
        if (metric === 'impr') return fmtInt(block.impressions);
        if (metric === 'cost') return <Money ads={block.cost_ads} store={block.cost_store} currencies={currencies} dash={!block.cost_ads} />;
        return <Money ads={block.cv_ads} store={block.cv_store} currencies={currencies} dash={!block.cv_store} />;
      }
    }
  }

  return (
    <div className="ads-table">
      <table>
        <thead>
          <tr className="ads-groups">
            <th className="c1" /><th className="c2" />
            <th colSpan={BASE_COLS.length} />
            <th colSpan={4}>7D</th>
            <th colSpan={4}>14D</th>
            <th colSpan={4}>30D</th>
            <th />
          </tr>
          <tr>
            <th className="c1"><input type="checkbox" checked={allPicked} onChange={() => onPickAll(rows)} aria-label="Select all" /></th>
            <th className="c2 sortable" onClick={() => onSort('title')} aria-sort={sort === 'title' ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}>
              Product{sort === 'title' ? <b> {dir === 'asc' ? '▴' : '▾'}</b> : null}
            </th>
            {cols.map(header)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.product_id} className={picked.has(row.product_id) ? 'picked' : ''}>
              <td className="c1"><input type="checkbox" checked={picked.has(row.product_id)} onChange={() => onPick(row.product_id)} aria-label={`Select ${row.title}`} /></td>
              <td className="c2">
                <span className="ads-prod">
                  {row.image_url ? <img src={row.image_url} alt="" loading="lazy" /> : <span className="ads-prod-blank" />}
                  <span className="ads-prod-text">
                    <span className="ads-prod-name">{row.title || (row.product_id ? `Product ${row.product_id}` : 'Unmapped')}</span>
                    <span className="ads-prod-id">{row.product_id || '—'}{row.variant_count ? ` · ${row.variant_count} var` : ''}</span>
                  </span>
                </span>
              </td>
              {cols.map(([key]) => <td key={key}>{cell(row, key)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
