const JUNK = /\b(1688|wholesale|factory|moq|supplier|alibaba|taobao|dropship)\b/i;
const US_WORDS = /\b(sweater|pants|sneakers|fall|color|gray)\b/i;
const UK_WORDS = /\b(jumper|trousers|trainers|autumn|colour|grey)\b/i;

function words(text) {
  return String(text || '').replace(/<[^>]+>/g, ' ').replace(/[^a-z0-9']+/gi, ' ').trim().split(/\s+/).filter(Boolean);
}

export function scoreCopy(copy, { candidate, store }) {
  const title = String(copy?.chosen_title || '');
  const body = String(copy?.description_html || '').replace(/<[^>]+>/g, ' ');
  const seo = String(copy?.seo_title || '');
  const text = `${title} ${body} ${seo}`;
  const breakdown = {};
  const titleLen = title.trim().length;
  breakdown.title_length = titleLen >= 20 && titleLen <= 80 ? 2 : titleLen > 0 && titleLen <= 120 ? 1 : 0;
  const bodyWords = words(body).length;
  breakdown.description_length = bodyWords >= 20 && bodyWords <= 180 ? 2 : bodyWords >= 8 ? 1 : 0;
  const keys = words(candidate?.keyword_title).map((word) => word.toLowerCase()).filter((word) => word.length > 3);
  const hay = text.toLowerCase();
  if (!keys.length) breakdown.keywords = 1;
  else {
    const hits = keys.filter((word) => hay.includes(word)).length;
    breakdown.keywords = Math.round((hits / keys.length) * 3);
  }
  const market = store?.market;
  if (market === 'UK') breakdown.spelling = US_WORDS.test(text) ? 0 : 2;
  else if (market === 'US' || market === 'CA') breakdown.spelling = UK_WORDS.test(text) ? 0 : 2;
  else breakdown.spelling = 2;
  breakdown.no_junk = JUNK.test(text) ? 0 : 2;
  const shouting = title.length > 3 && title === title.toUpperCase() && /[A-Z]/.test(title);
  breakdown.not_shouting = shouting ? 0 : 1;
  const score = Object.values(breakdown).reduce((sum, value) => sum + value, 0);
  return { score, breakdown };
}

export function pickBestCopy(copies, context) {
  const ranked = (copies || []).map((copy, index) => ({
    copy,
    index,
    ...scoreCopy(copy, context),
  }));
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  if (!ranked.length) return { chosen: null, runners_up: [] };
  return { chosen: ranked[0], runners_up: ranked.slice(1) };
}
