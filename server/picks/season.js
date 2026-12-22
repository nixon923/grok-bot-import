// server/picks/season.js

export function vancouverDateParts(now) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = fmt.formatToParts(now);
  return {
    year: Number(parts.find((p) => p.type === 'year').value),
    month: Number(parts.find((p) => p.type === 'month').value), // 1-based
    day: Number(parts.find((p) => p.type === 'day').value),
  };
}

export function hemisphereOf(market) {
  const m = String(market || '').toUpperCase().trim();
  if (m === 'AU' || m === 'NZ' || m === 'ZA') return 'south';
  return 'north';
}

export function seasonOfDate(date, hemisphere = 'north') {
  const { month } = vancouverDateParts(date); // 1-based
  let season;
  if (month >= 10 || month <= 2) season = 'winter';
  else if (month >= 4 && month <= 8) season = 'summer';
  else season = 'evergreen';
  if (hemisphere === 'south') {
    if (season === 'winter') season = 'summer';
    else if (season === 'summer') season = 'winter';
  }
  return season;
}

export function seasonWindow(now = new Date(), leadWeeks = 12, hemisphere = 'north') {
  const lead = Number.isFinite(Number(leadWeeks)) ? Number(leadWeeks) : 12;
  const aheadDate = new Date(now.getTime() + lead * 7 * 86400000);
  return { current: seasonOfDate(now, hemisphere), ahead: seasonOfDate(aheadDate, hemisphere) };
}

export function isInSeason(season, window) {
  if (!season || season === 'evergreen') return true;
  return season === window.current || season === window.ahead;
}

/** R107: 'now' (current season), 'ahead' (next season, stock early), 'all' (evergreen), 'off'. */
export function seasonFit(season, window) {
  if (!season || season === 'evergreen' || season === 'all') return 'all';
  if (season === window.current) return 'now';
  if (season === window.ahead) return 'ahead';
  return 'off';
}
