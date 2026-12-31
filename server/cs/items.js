// R120: what is a product and what is only a service line on the order.
// Shipping protection, insurance, gift wrap and tips are sold as line items, so they used to
// show up as "the product", sometimes first and with their own picture. Real products come
// first, everywhere; a service line keeps its name and price but has no picture.
const SERVICE = /\b(?:(?:shipping|package|parcel|delivery|route|order|return|checkout)\s*\+?\s*(?:protection|insurance|guarantee|assurance)|protect(?:ed)? (?:my|your) (?:order|package|parcel)|protection plan|insurance|navidium|shipinsure|seel|gift\s*-?wrap(?:ping)?|gift box add-?on|priority (?:processing|handling|shipping)|express (?:processing|shipping)|carbon[- ]neutral (?:order|shipping))\b|^\s*(?:tip|gratuity)\s*$/i;
// "Gift wrap dress" or "Phone protection case" is still something they wear or use.
const PRODUCT_WORD = /\b(?:dress|shirt|top|coat|jacket|jumper|sweater|cardigan|trousers?|pants|jeans|skirt|shoes?|boots?|sneakers?|trainers?|sandals?|bag|scarf|hat|gloves?|socks?|blazer|vest|hoodie|pyjamas?|pajamas?|bra|blouse|shorts|suit|slippers?|loafers?|leggings|case|cover|phone|screen)\b/i;

export function isServiceItem(item) {
  const title = String(item?.title || '');
  if (!title) return false;
  if (item.service === true) return true;
  return SERVICE.test(title) && !PRODUCT_WORD.test(title);
}

// Products first in their own order, services after them, without a picture.
export function sortItems(items) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  const services = list.filter(isServiceItem);
  if (!services.length) return list;
  return [...list.filter((i) => !isServiceItem(i)), ...services.map((i) => ({ ...i, image: '', service: true }))];
}

export function realItems(facts) {
  return (facts?.line_items || []).filter((i) => i?.title && !isServiceItem(i));
}

// The same facts with the items in the right order. Old tickets have them stored as Shopify
// sent them, so this runs when facts are read, not only when they are saved.
export function arrangeFacts(facts) {
  if (!facts?.line_items?.some?.(isServiceItem)) return facts;
  return { ...facts, line_items: sortItems(facts.line_items) };
}
