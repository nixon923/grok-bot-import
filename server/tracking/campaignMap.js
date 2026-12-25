// R113: one place that turns whatever a URL said (ID, name, ad ID in the wrong slot, only the
// ad) into the platform's own campaign / ad set / ad. Pure once loaded; reads saved rows only.
const TABLES = { google: 'metrics_google_entities_daily', meta: 'metrics_meta_entities_daily' };
const str = (v) => String(v ?? '').trim();
const nameKey = (v) => str(v).toLowerCase().replace(/\+/g, ' ').replace(/\s+/g, ' ');

/** { campaign|adset|ad: Map(id → { parent, name }), names: Map(level|name → id or null when repeated) } */
export function loadCampaignMap(db, slug, channel) {
  const map = { campaign: new Map(), adset: new Map(), ad: new Map(), names: new Map() };
  const add = (level, id, parent, name) => {
    if (!map[level] || !id) return;
    const cur = map[level].get(id);
    map[level].set(id, { parent: str(parent) || cur?.parent || '', name: str(name) || cur?.name || '' });
    const n = nameKey(name);
    if (!n) return;
    const k = `${level}|${n}`;
    const had = map.names.get(k);
    map.names.set(k, had === undefined || had === id ? id : null);
  };
  try {
    for (const r of db.prepare(
      `SELECT level, entity_id, MAX(parent_id) parent_id, name FROM ${TABLES[channel]} WHERE store_slug = ? GROUP BY level, entity_id, name ORDER BY MAX(date)`,
    ).all(slug)) add(r.level, str(r.entity_id), r.parent_id, r.name);
  } catch { /* table missing */ }
  try {
    for (const r of db.prepare('SELECT level, entity_id, parent_id, name FROM ads_entity_settings WHERE store_slug = ? AND channel = ?').all(slug, channel)) {
      add(r.level, str(r.entity_id), r.parent_id, r.name);
    }
  } catch { /* table missing */ }
  return map;
}

/** [campaign, adset, ad] → the same three, corrected. Unknown values are left as they came. */
export function resolvePath(map, channel, campaign, adset, ad) {
  let c = str(campaign); let a = str(adset); let d = str(ad);
  const byName = (level, v) => (v && !map[level].has(v) ? map.names.get(`${level}|${nameKey(v)}`) || v : v);
  // An ad ID in the ad set slot (Google suffix: utm_content={creative}).
  if (a && !map.adset.has(a) && map.ad.has(a)) { if (!d) d = a; a = map.ad.get(a).parent; }
  c = byName('campaign', c); a = byName('adset', a); d = byName('ad', d);
  // The ad knows its ad set, the ad set knows its campaign.
  if (map.ad.has(d)) { const p = map.ad.get(d).parent; if (p && !map.adset.has(a)) a = p; }
  if (map.adset.has(a)) {
    const p = map.adset.get(a).parent;
    if (p && !map.campaign.has(c)) c = p;
    // Known campaign, but the ad set belongs to another one: keep the campaign, drop the rest.
    else if (p && p !== c) { a = ''; d = ''; }
  }
  return [c, a, channel === 'google' ? '' : d];
}
