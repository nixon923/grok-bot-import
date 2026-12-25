/**
 * Import v2 — per-store locale helpers.
 * Deterministic (no AI). Tested with goldens.
 */

// ---------------------------------------------------------------------------
// Option labels
// ---------------------------------------------------------------------------

/** Returns the localized Shopify option names for a store's rules. */
export function optionLabels(storeRules) {
  return {
    size: storeRules?.size_option_label || 'Size',
    color: storeRules?.color_option_label || 'Color',
  };
}

// ---------------------------------------------------------------------------
// Colour / variant dictionaries
// ---------------------------------------------------------------------------

// Chinese → English colour translation (common 1688 / AliExpress names).
export const CN_COLOUR = {
  '黑色': 'Black', '黑': 'Black', '亮面黑': 'Glossy Black', '哑光黑': 'Matte Black',
  '白色': 'White', '白': 'White', '米白': 'Ivory', '奶白': 'Cream',
  '红色': 'Red', '红': 'Red', '酒红': 'Wine', '枣红': 'Burgundy', '玫红': 'Rose',
  '蓝色': 'Blue', '蓝': 'Blue', '深蓝': 'Navy', '浅蓝': 'Sky Blue', '宝蓝': 'Royal Blue', '湖蓝': 'Teal',
  '绿色': 'Green', '绿': 'Green', '军绿': 'Green', '墨绿': 'Forest', '浅绿': 'Sage', '草绿': 'Green',
  '黄色': 'Yellow', '黄': 'Yellow',
  '粉色': 'Pink', '粉': 'Pink', '浅粉': 'Blush', '粉红': 'Pink',
  '紫色': 'Purple', '紫': 'Purple',
  '橙色': 'Orange', '橙': 'Orange',
  '棕色': 'Brown', '棕': 'Brown', '咖啡色': 'Coffee', '咖啡': 'Coffee', '深咖': 'Espresso',
  '灰色': 'Grey', '灰': 'Grey', '深灰': 'Dark Grey', '浅灰': 'Light Grey',
  '米色': 'Beige', '杏色': 'Apricot', '卡其': 'Khaki', '卡其色': 'Khaki',
  '驼色': 'Khaki', '焦糖色': 'Caramel', '焦糖': 'Caramel',
  '银色': 'Silver', '金色': 'Gold', '香槟': 'Champagne', '香槟色': 'Champagne',
  '藏青': 'Navy', '藏蓝': 'Navy', '天蓝': 'Sky Blue',
  '豆沙': 'Mauve', '豆沙色': 'Mauve',
  '裸色': 'Nude', '裸粉': 'Nude Pink',
  '透明': 'Clear', '彩色': 'Multicolor',
  '雾霾蓝': 'Haze Blue', '雾蓝': 'Haze Blue', '灰蓝': 'Grey Blue', '牛仔蓝': 'Denim Blue',
  '紫罗兰': 'Lavender', '浅紫': 'Lavender', '香芋紫': 'Lavender', '薰衣草紫': 'Lavender',
  '姜黄': 'Mustard', '芥末黄': 'Mustard', '砖红': 'Brick Red', '铁锈红': 'Rust',
  '豹纹': 'Leopard', '花色': 'Multicolor', '湖绿': 'Teal', '翠绿': 'Emerald', '墨绿色': 'Forest',
  '巧克力色': 'Chocolate', '摩卡': 'Mocha', '桃粉': 'Peach', '蜜桃': 'Peach', '青色': 'Cyan',
  '加绒': 'Fleece-Lined', '加绒黑': 'Fleece-Lined Black', '加绒棕': 'Fleece-Lined Brown',
};

// ---------------------------------------------------------------------------
// CN → EN keyword map (§6 — for 1688 title keywords)
// ---------------------------------------------------------------------------

export const CN_KEYWORD_MAP = {
  '真皮': 'Genuine Leather',
  '英伦风': 'British Style',
  '厚底': 'Platform',
  '松糕': 'Platform',
  '乐福鞋': 'Loafers',
  '学院风': 'Preppy',
  '套脚': 'Slip-On',
  '加绒': 'Fleece-Lined',
  '玛丽珍': 'Mary Jane',
  '增高': 'Height-Boosting',
  '冬季': 'Winter',
  '冬款': 'Winter',
  '秋冬': 'Winter Spring',
  '单鞋': 'Flats',
  '高跟': 'High Heel',
  '低跟': 'Low Heel',
  '粗跟': 'Chunky Heel',
  '细跟': 'Stiletto',
  '方头': 'Square Toe',
  '尖头': 'Pointed Toe',
  '圆头': 'Round Toe',
  '一字带': 'Ankle Strap',
  '鱼嘴': 'Peep Toe',
  '穆勒': 'Mule',
  '拖鞋': 'Slides',
  '凉鞋': 'Sandals',
  '靴子': 'Boots',
  '短靴': 'Ankle Boots',
  '长靴': 'Knee-High Boots',
  '雪地靴': 'Snow Boots',
  '马丁靴': 'Combat Boots',
  '运动鞋': 'Sneakers',
  '帆布鞋': 'Canvas Shoes',
  '皮鞋': 'Leather Shoes',
  '豆豆鞋': 'Driving Moccasins',
  '牛皮': 'Cowhide Leather',
  '羊皮': 'Sheepskin Leather',
  '漆皮': 'Patent Leather',
  '绒面': 'Suede',
  '磨砂': 'Suede',
  '绒毛': 'Fleece-Lined',
  '毛绒': 'Fleece-Lined',
};

/**
 * Translate an array of 1688 title keywords to English.
 * @param {string[]} keywords - raw Chinese keywords
 * @returns {string[]}
 */
export function translateKeywords(keywords) {
  if (!Array.isArray(keywords)) return [];
  const result = [];
  const seen = new Set();
  for (const kw of keywords) {
    const en = CN_KEYWORD_MAP[kw] || kw;
    const lower = en.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(en);
    }
  }
  return result;
}

const EN_COLOUR_CLEANUP = {
  'army green': 'Green',
  'military green': 'Green',
  'olive green': 'Green',
  olive: 'Green',
  'dark green': 'Forest',
  'light green': 'Sage',
  'grass green': 'Green',
  green: 'Green',
  'wine red': 'Burgundy',
  wine: 'Burgundy',
  'dark red': 'Burgundy',
  'light blue': 'Sky Blue',
  'royal blue': 'Royal Blue',
  'navy blue': 'Navy',
  navy: 'Navy',
  'dark blue': 'Navy',
  'sky blue': 'Sky Blue',
  'rose red': 'Rose',
  'light pink': 'Blush',
  'dark grey': 'Dark Grey',
  charcoal: 'Dark Grey',
  'charcoal grey': 'Dark Grey',
  'charcoal gray': 'Dark Grey',
  'light grey': 'Light Grey',
  grey: 'Grey',
  gray: 'Grey',
  'dark gray': 'Dark Grey',
  'light gray': 'Light Grey',
  beige: 'Beige',
  'off white': 'Cream',
  'off-white': 'Cream',
  camel: 'Khaki',
  khaki: 'Khaki',
  apricot: 'Beige',
  coffee: 'Brown',
  'dark coffee': 'Espresso',
  'milk white': 'Ivory',
  'rice white': 'Ivory',
  'fluorescent green': 'Lime',
  'lake blue': 'Teal',
  'bean paste': 'Mauve',
  'plus velvet': 'Fleece-Lined',
  'velvet': 'Fleece-Lined',
  'plush': 'Fleece-Lined',
  'fleece lined': 'Fleece-Lined',
  'fleece-lined': 'Fleece-Lined',
  'with fleece': 'Fleece-Lined',
  'lined': 'Lined',
  'leopard print': 'Leopard',
  multi: 'Multicolor',
  multicolour: 'Multicolor',
  'multi-color': 'Multicolor',
  'multi-colour': 'Multicolor',
  'gray blue': 'Grey Blue',
  'grey-blue': 'Grey Blue',
  'gray-blue': 'Grey Blue',
  'haze blue': 'Haze Blue',
  'mist blue': 'Haze Blue',
  'misty blue': 'Haze Blue',
  'dusty blue': 'Haze Blue',
  'denim blue': 'Denim Blue',
  'brick red': 'Brick Red',
  'mustard yellow': 'Mustard',
  'emerald green': 'Emerald',
  'lime green': 'Lime',
};

const EN_COMPOUND_MODIFIER_MAP = {
  'plus velvet': 'Fleece-Lined',
  'with velvet': 'Fleece-Lined',
  'velvet': 'Fleece-Lined',
  'plush': 'Fleece-Lined',
  'fleece lined': 'Fleece-Lined',
  'fleece-lined': 'Fleece-Lined',
  'with fleece': 'Fleece-Lined',
  'padded': 'Padded',
  'quilted': 'Quilted',
  'lined': 'Lined',
};

function titleCase(s) {
  return titleCaseUnicode(s);
}

/**
 * Normalize an English colour string that may contain parenthetical modifiers,
 * e.g. "Bright black (plus velvet)" → "Glossy Black Fleece-Lined"
 * "Matte black" → "Matte Black"
 */
function normalizeEnCompound(name) {
  let s = String(name || '').trim();
  // Extract parenthetical modifier
  const parenMatch = s.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (parenMatch) {
    const base = parenMatch[1].trim();
    const modifier = parenMatch[2].trim().toLowerCase();
    const mappedMod = EN_COMPOUND_MODIFIER_MAP[modifier];
    const baseClean = EN_COLOUR_CLEANUP[base.toLowerCase()] || titleCase(base);
    return mappedMod ? `${baseClean} ${mappedMod}` : `${baseClean} ${titleCase(modifier)}`;
  }
  // Plain cleanup
  const lower = s.toLowerCase();
  if (EN_COLOUR_CLEANUP[lower]) return EN_COLOUR_CLEANUP[lower];
  return titleCase(s);
}

const DE_COLOUR = {
  black: 'Schwarz',
  white: 'Weiß',
  red: 'Rot',
  blue: 'Blau',
  green: 'Grün',
  yellow: 'Gelb',
  pink: 'Rosa',
  purple: 'Lila',
  orange: 'Orange',
  brown: 'Braun',
  grey: 'Grau',
  gray: 'Grau',
  beige: 'Beige',
  navy: 'Marineblau',
  olive: 'Oliv',
  cream: 'Creme',
  camel: 'Kamel',
  khaki: 'Khaki',
  burgundy: 'Burgund',
  wine: 'Weinrot',
  charcoal: 'Anthrazit',
  ivory: 'Elfenbein',
  teal: 'Petrol',
  coral: 'Koralle',
  mint: 'Mint',
  mauve: 'Mauve',
  sage: 'Salbei',
  forest: 'Waldgrün',
  rose: 'Rosé',
  blush: 'Puderrosa',
  apricot: 'Aprikose',
  coffee: 'Kaffee',
  espresso: 'Espresso',
};

const CN_MODIFIERS = new Set(['Fleece-Lined']);
const CN_KEYS_BY_LENGTH = Object.keys(CN_COLOUR).sort((a, b) => b.length - a.length);

/** Strip brackets / separators so 亮面黑（加绒） and 亮面黑加绒 compare equal. */
export function normalizeCnVariant(name) {
  return String(name || '').replace(/[（）()【】\[\]{}「」\s+＋/、,，\-_·]/g, '').trim();
}

/**
 * Translate a Chinese colour made of known pieces (longest match first).
 * Returns null unless every Chinese character is covered, so nothing half-translated slips through.
 */
export function translateCnCompound(name) {
  const s = normalizeCnVariant(name);
  if (!s) return null;
  const colours = [];
  const modifiers = [];
  let i = 0;
  while (i < s.length) {
    const key = CN_KEYS_BY_LENGTH.find((k) => s.startsWith(k, i));
    if (key) {
      const en = CN_COLOUR[key];
      (CN_MODIFIERS.has(en) ? modifiers : colours).push(en);
      i += key.length;
      continue;
    }
    // Keep ASCII letters/digits (e.g. model codes) as-is
    const m = /^[A-Za-z0-9.]+/.exec(s.slice(i));
    if (m) { colours.push(m[0]); i += m[0].length; continue; }
    return null;
  }
  const parts = [...new Set([...colours, ...modifiers])];
  return parts.length ? parts.join(' ') : null;
}

export function stripColourWord(name) {
  return String(name || '')
    .replace(/颜色/g, ' ')
    .replace(/\bcolou?rs?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// R93 — bidirectional option label / value translation
// ---------------------------------------------------------------------------

/** 'en' | 'en-GB' | 2-letter base. en_GB / en-gb → 'en-GB'. */
export function normalizeLang(code) {
  const s = String(code || '').trim();
  if (/^en[-_]gb$/i.test(s)) return 'en-GB';
  const m = /^([a-z]{2})(?:[-_][a-z0-9]+)?$/i.exec(s);
  return m ? m[1].toLowerCase() : 'en';
}

const isEnLang = (lang) => lang === 'en' || lang === 'en-GB';

/** Unicode-safe title case: grün → Grün (never GrüN). Short acronyms (US, XL) keep their case. */
export function titleCaseUnicode(s) {
  return String(s || '').replace(/[\p{L}][\p{L}\p{M}'’]*/gu, (word, offset, whole) => {
    const prev = offset > 0 ? whole[offset - 1] : '';
    if (prev && !/[\s\-/()]/.test(prev)) return word;
    const upper = word === word.toUpperCase() && word !== word.toLowerCase();
    const rest = upper && word.length > 3 ? word.slice(1).toLowerCase() : word.slice(1);
    return word[0].toUpperCase() + rest;
  });
}

const COLOR_NAME_RE = /color|colour|couleur|coloris|farbe|farbton|kleur|colore|färg|farve|kolor|颜色|色彩/i;
const COLOR_WORD_RE = /(?:^|[^\p{L}])(?:shade|tone|wash|cor)(?:[^\p{L}]|$)/iu;
const SIZE_NAME_RE = /size|größe|groesse|grosse|taille|pointure|talla|tamaño|taglia|maat|tamanho|storlek|størrelse|rozmiar|尺码|尺寸|码号/i;

export function isColorOptionName(name) {
  const s = String(name || '');
  return COLOR_NAME_RE.test(s) || COLOR_WORD_RE.test(s);
}

export function isSizeOptionName(name) {
  return SIZE_NAME_RE.test(String(name || ''));
}

const UNIVERSAL_SIZE_RE = new RegExp([
  '^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[2-8]XL|OS|XS/S|S/M|M/L|L/XL|XL/XXL|XXS/XS|2XL/3XL)$',
  '^(?:(?:EU|US|UK|CN|FR|IT|AU|JP)\\s*)?\\d{1,3}(?:[.,]\\d)?(?:\\s*(?:cm|mm|in|y|m))?$',
  '^(?:(?:EU|US|UK|CN|FR|IT|AU|JP)\\s*)?\\d{1,3}(?:[.,]\\d)?\\s*[-/]\\s*\\d{1,3}(?:[.,]\\d)?\\s*(?:cm|y|m)?$',
  '^W\\d{2}(?:\\s*L\\d{2})?$',
  '^\\d{1,2}(?:-\\d{1,2})?\\s*Y$',
].join('|'), 'i');

/** Sizes that mean the same in every language and must never be translated. */
export function isUniversalSizeToken(value) {
  return UNIVERSAL_SIZE_RE.test(String(value || '').trim());
}

// Rows are [canonical EN, de[], fr[], nl[], es[], it[]]; the first entry of each list is the output form.
const COLOUR_ROWS = [
  ['Black', ['Schwarz'], ['Noir'], ['Zwart'], ['Negro'], ['Nero']],
  ['White', ['Weiß', 'Weiss'], ['Blanc'], ['Wit'], ['Blanco'], ['Bianco']],
  ['Brown', ['Braun'], ['Marron'], ['Bruin'], ['Marrón', 'Marron'], ['Marrone']],
  ['Dark Brown', ['Dunkelbraun'], ['Marron foncé'], ['Donkerbruin'], ['Marrón oscuro'], ['Marrone scuro']],
  ['Light Brown', ['Hellbraun'], ['Marron clair'], ['Lichtbruin'], ['Marrón claro'], ['Marrone chiaro']],
  ['Tan', [], ['Fauve'], [], [], []],
  ['Red', ['Rot'], ['Rouge'], ['Rood'], ['Rojo'], ['Rosso']],
  ['Blue', ['Blau'], ['Bleu'], ['Blauw'], ['Azul'], ['Blu']],
  ['Navy', ['Marineblau'], ['Bleu marine'], ['Marineblauw'], ['Azul marino'], ['Blu navy']],
  ['Dark Blue', ['Dunkelblau'], ['Bleu foncé'], ['Donkerblauw'], ['Azul oscuro'], ['Blu scuro']],
  ['Sky Blue', ['Hellblau'], ['Bleu ciel'], ['Lichtblauw'], ['Azul cielo'], ['Azzurro']],
  ['Royal Blue', ['Königsblau'], ['Bleu roi'], ['Koningsblauw'], ['Azul rey'], ['Blu reale']],
  ['Green', ['Grün'], ['Vert'], ['Groen'], ['Verde'], ['Verde']],
  ['Dark Green', ['Dunkelgrün'], ['Vert foncé'], ['Donkergroen'], ['Verde oscuro'], ['Verde scuro']],
  ['Forest', ['Waldgrün'], ['Vert sapin'], ['Bosgroen'], ['Verde bosque'], ['Verde bosco']],
  ['Sage', ['Salbei'], ['Vert sauge'], ['Saliegroen'], ['Verde salvia'], ['Verde salvia']],
  ['Olive', ['Oliv', 'Olivgrün'], ['Olive', 'Vert olive'], ['Olijfgroen'], ['Oliva'], ['Oliva']],
  ['Grey', ['Grau'], ['Gris'], ['Grijs'], ['Gris'], ['Grigio']],
  ['Charcoal', ['Anthrazit'], ['Gris anthracite', 'Anthracite'], ['Antraciet'], ['Antracita'], ['Antracite']],
  ['Dark Grey', ['Dunkelgrau'], ['Gris foncé'], ['Donkergrijs'], ['Gris oscuro'], ['Grigio scuro']],
  ['Light Grey', ['Hellgrau'], ['Gris clair'], ['Lichtgrijs'], ['Gris claro'], ['Grigio chiaro']],
  ['Beige', ['Beige'], ['Beige'], ['Beige'], ['Beige'], ['Beige']],
  ['Cream', ['Creme'], ['Crème'], ['Crème'], ['Crema'], ['Crema']],
  ['Ivory', ['Elfenbein'], ['Ivoire'], ['Ivoor'], ['Marfil'], ['Avorio']],
  ['Camel', ['Kamel'], ['Camel'], ['Kameel'], ['Camel'], ['Cammello']],
  ['Khaki', ['Khaki'], ['Kaki'], ['Kaki'], ['Caqui'], ['Cachi']],
  ['Caramel', ['Karamell'], ['Caramel'], ['Karamel'], ['Caramelo'], ['Caramello']],
  ['Coffee', ['Kaffee'], ['Café'], ['Koffie'], ['Café'], ['Caffè']],
  ['Espresso', ['Espresso'], ['Espresso'], ['Espresso'], ['Espresso'], ['Espresso']],
  ['Pink', ['Rosa'], ['Rose'], ['Roze'], ['Rosa'], ['Rosa']],
  ['Blush', ['Puderrosa'], ['Rose poudré'], ['Poederroze'], ['Rosa empolvado'], ['Rosa cipria']],
  ['Burgundy', ['Burgund', 'Bordeauxrot'], ['Bordeaux', 'Bourgogne'], ['Bordeaux'], ['Burdeos'], ['Bordeaux']],
  ['Wine', ['Weinrot'], ['Vin'], ['Wijnrood'], ['Vino'], ['Vino']],
  ['Purple', ['Lila'], ['Violet'], ['Paars'], ['Morado'], ['Viola']],
  ['Yellow', ['Gelb'], ['Jaune'], ['Geel'], ['Amarillo'], ['Giallo']],
  ['Orange', ['Orange'], ['Orange'], ['Oranje'], ['Naranja'], ['Arancione']],
  ['Silver', ['Silber'], ['Argent'], ['Zilver'], ['Plata'], ['Argento']],
  ['Gold', ['Gold'], ['Doré', 'Or'], ['Goud'], ['Dorado', 'Oro'], ['Oro']],
  ['Champagne', ['Champagner'], ['Champagne'], ['Champagne'], ['Champán'], ['Champagne']],
  ['Teal', ['Petrol'], ['Bleu pétrole'], ['Petrol'], ['Verde azulado'], ['Petrolio']],
  ['Coral', ['Koralle'], ['Corail'], ['Koraal'], ['Coral'], ['Corallo']],
  ['Mint', ['Mint', 'Minze'], ['Menthe'], ['Mint'], ['Menta'], ['Menta']],
  ['Mauve', ['Mauve'], ['Mauve'], ['Mauve'], ['Malva'], ['Malva']],
  ['Apricot', ['Aprikose'], ['Abricot'], ['Abrikoos'], ['Albaricoque'], ['Albicocca']],
  ['Nude', ['Nude'], ['Nude'], ['Nude'], ['Nude'], ['Nude']],
  ['Multicolor', ['Mehrfarbig'], ['Multicolore'], ['Meerkleurig'], ['Multicolor'], ['Multicolore']],
  ['Clear', ['Transparent'], ['Transparent'], ['Transparant'], ['Transparente'], ['Trasparente']],
  ['Rose', ['Rosé'], [], [], [], []],
  ['Lime', ['Limettengrün', 'Limette'], ['Vert citron'], ['Limoen'], ['Lima'], ['Lime']],
  ['Turquoise', ['Türkis'], ['Turquoise'], ['Turquoise'], ['Turquesa'], ['Turchese']],
  ['Cyan', ['Cyan'], ['Cyan'], ['Cyaan'], ['Cian'], ['Ciano']],
  ['Lavender', ['Lavendel'], ['Lavande'], ['Lavendel'], ['Lavanda'], ['Lavanda']],
  ['Lilac', ['Flieder'], ['Lilas'], ['Lila'], ['Lila'], ['Lilla']],
  ['Fuchsia', ['Fuchsia'], ['Fuchsia'], ['Fuchsia'], ['Fucsia'], ['Fucsia']],
  ['Magenta', ['Magenta'], ['Magenta'], ['Magenta'], ['Magenta'], ['Magenta']],
  ['Peach', ['Pfirsich'], ['Pêche'], ['Perzik'], ['Melocotón'], ['Pesca']],
  ['Mustard', ['Senfgelb', 'Senf'], ['Moutarde'], ['Mosterd'], ['Mostaza'], ['Senape']],
  ['Rust', ['Rostrot', 'Rost'], ['Rouille'], ['Roest'], ['Óxido'], ['Ruggine']],
  ['Brick Red', ['Ziegelrot'], ['Rouge brique'], ['Steenrood'], ['Rojo ladrillo'], ['Rosso mattone']],
  ['Taupe', ['Taupe'], ['Taupe'], ['Taupe'], ['Taupe'], ['Tortora']],
  ['Chocolate', ['Schokobraun', 'Schokolade'], ['Chocolat'], ['Chocolade'], ['Chocolate'], ['Cioccolato']],
  ['Mocha', ['Mokka'], ['Moka'], ['Mokka'], ['Moca'], ['Moka']],
  ['Emerald', ['Smaragdgrün'], ['Émeraude'], ['Smaragdgroen'], ['Esmeralda'], ['Smeraldo']],
  ['Grey Blue', ['Graublau'], ['Bleu gris'], ['Grijsblauw'], ['Azul grisáceo'], ['Grigio azzurro']],
  ['Haze Blue', ['Rauchblau'], ['Bleu brume'], ['Nevelblauw'], ['Azul bruma'], ['Blu polvere']],
  ['Denim Blue', ['Jeansblau'], ['Bleu jean'], ['Denimblauw'], ['Azul vaquero'], ['Blu denim']],
  ['Leopard', ['Leopard', 'Leomuster'], ['Léopard'], ['Luipaard'], ['Leopardo'], ['Leopardato']],
];

// Garment pieces sold as a variant value ("Set", "Top", "Pants"). Not colours.
const GARMENT_ROWS = [
  ['Set', ['Set'], ['Ensemble'], ['Set'], ['Conjunto'], ['Completo']],
  ['Top', ['Oberteil'], ['Haut'], ['Top'], ['Top'], ['Top']],
  ['Pants', ['Hose'], ['Pantalon'], ['Broek'], ['Pantalón'], ['Pantaloni'], ['trousers']],
  ['Skirt', ['Rock'], ['Jupe'], ['Rok'], ['Falda'], ['Gonna']],
  ['Dress', ['Kleid'], ['Robe'], ['Jurk'], ['Vestido'], ['Vestito']],
  ['Coat', ['Mantel'], ['Manteau'], ['Jas'], ['Abrigo'], ['Cappotto']],
  ['Jacket', ['Jacke'], ['Veste'], ['Jasje'], ['Chaqueta'], ['Giacca']],
  ['Vest', ['Weste'], ['Gilet'], ['Gilet'], ['Chaleco'], ['Gilet']],
  ['Shirt', ['Hemd'], ['Chemise'], ['Overhemd'], ['Camisa'], ['Camicia']],
  ['Shorts', ['Shorts'], ['Short'], ['Korte broek'], ['Pantalón corto'], ['Pantaloncini']],
];

// Size / fit / length words (not colours).
const SIZE_WORD_ROWS = [
  ['One Size', ['Einheitsgröße', 'Einheitsgrösse', 'Einheitsgroesse'], ['Taille unique'], ['Één maat', 'Een maat'], ['Talla única', 'Talla unica'], ['Taglia unica'], ['free size', 'onesize', 'one-size']],
  ['Short', ['Kurz'], ['Court'], ['Kort'], ['Corto'], ['Corto']],
  ['Regular', ['Normal'], ['Standard'], ['Normaal'], ['Normal'], ['Normale']],
  ['Long', ['Lang'], ['Long'], ['Lang'], ['Largo'], ['Lungo']],
  ['Petite', ['Kurzgröße'], ['Petite'], ['Petite'], ['Petite'], ['Petite']],
  ['Tall', ['Langgröße'], ['Grande taille'], ['Tall'], ['Alto'], ['Alto']],
  ['Small', ['Klein'], ['Petit'], ['Klein'], ['Pequeño'], ['Piccolo']],
  ['Medium', ['Mittel'], ['Moyen'], ['Medium'], ['Mediano'], ['Medio']],
  ['Large', ['Groß', 'Gross'], ['Grand'], ['Groot'], ['Grande'], ['Grande']],
];

// Standalone modifiers (also used inside parentheses).
const MODIFIER_ROWS = [
  ['Fleece-Lined', ['Gefüttert'], ['Doublé polaire'], ['Gevoerd'], ['Forrado polar'], ['Foderato in pile']],
  ['Padded', ['Wattiert'], ['Rembourré'], ['Gewatteerd'], ['Acolchado'], ['Imbottito']],
  ['Quilted', ['Gesteppt'], ['Matelassé'], ['Gewatteerd'], ['Acolchado'], ['Trapuntato']],
  ['Matte', ['Matt'], ['Mat'], ['Mat'], ['Mate'], ['Opaco']],
  ['Glossy', ['Glänzend'], ['Brillant'], ['Glanzend'], ['Brillante'], ['Lucido']],
  ['Washed', ['Verwaschen'], ['Délavé'], ['Gewassen'], ['Lavado'], ['Délavé']],
  ['Heather', ['Meliert'], ['Chiné'], ['Gemêleerd'], ['Jaspeado'], ['Mélange']],
  ['Striped', ['Gestreift'], ['Rayé'], ['Gestreept'], ['Rayas'], ['Righe']],
  ['Plaid', ['Kariert'], ['À carreaux'], ['Geruit'], ['Cuadros'], ['Quadri']],
  ['Floral', ['Geblümt'], ['Fleuri'], ['Bloemen'], ['Floral'], ['Fiorato']],
];

const LANG_COLS = ['de', 'fr', 'nl', 'es', 'it'];

/** Lowercase, drop accents, ß→ss, collapse spaces — the lookup key. */
function foldKey(s) {
  return String(s || '').toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[\s_]+/g, ' ').trim();
}

const FROM_EN = { de: {}, fr: {}, nl: {}, es: {}, it: {} };
const TO_EN = new Map();     // folded foreign word → canonical EN
const EN_KNOWN = new Set();  // folded English words we must not treat as foreign

function addRows(rows, { extraCol = false } = {}) {
  for (const row of rows) {
    const en = row[0];
    const enKey = foldKey(en);
    EN_KNOWN.add(enKey);
    LANG_COLS.forEach((lang, i) => {
      const forms = row[i + 1] || [];
      if (forms[0] && !FROM_EN[lang][enKey]) FROM_EN[lang][enKey] = forms[0];
    });
    if (extraCol) for (const alt of row[6] || []) EN_KNOWN.add(foldKey(alt));
  }
  for (const row of rows) {
    const en = row[0];
    LANG_COLS.forEach((lang, i) => {
      for (const form of row[i + 1] || []) {
        const k = foldKey(form);
        if (k && !EN_KNOWN.has(k) && !TO_EN.has(k)) TO_EN.set(k, en);
      }
    });
    for (const alt of (extraCol ? row[6] : null) || []) TO_EN.set(foldKey(alt), en);
  }
}
addRows(COLOUR_ROWS);
addRows(SIZE_WORD_ROWS, { extraCol: true });
addRows(MODIFIER_ROWS, { extraCol: true });
addRows(GARMENT_ROWS, { extraCol: true });
EN_KNOWN.add('gray'); EN_KNOWN.add('grey');
for (const k of Object.keys(DE_COLOUR)) EN_KNOWN.add(k);
// Existing German renderings win over the generic table (golden-tested).
for (const [k, v] of Object.entries(DE_COLOUR)) FROM_EN.de[k] = v;
FROM_EN.de.gray = FROM_EN.de.grey;
for (const lang of LANG_COLS) FROM_EN[lang].gray = FROM_EN[lang].grey;
// 'free size' is an English alias of One Size, not a foreign word.
for (const lang of LANG_COLS) FROM_EN[lang]['free size'] = FROM_EN[lang]['one size'];
TO_EN.delete('free size');

// Dark/Light prefixes and suffixes per language.
const DARK_PREFIX = /^(dunkel|donker)(?=\p{L})/iu;
const LIGHT_PREFIX = /^(hell|licht)(?=\p{L})/iu;
const MOD_SUFFIX = [
  [/\s+(fonc[eé])$/i, 'Dark'], [/\s+(clair)$/i, 'Light'],
  [/\s+(oscuro)$/i, 'Dark'], [/\s+(claro)$/i, 'Light'],
  [/\s+(scuro)$/i, 'Dark'], [/\s+(chiaro)$/i, 'Light'],
];

/** Foreign word/phrase → canonical English (or null). */
function foreignToCanonical(text) {
  const k = foldKey(text);
  if (!k) return null;
  if (TO_EN.has(k)) return TO_EN.get(k);
  if (EN_KNOWN.has(k)) return null;
  // Fused German/Dutch: dunkelbraun, hellblau, donkergroen
  for (const [re, mod] of [[DARK_PREFIX, 'Dark'], [LIGHT_PREFIX, 'Light']]) {
    const m = re.exec(text.trim());
    if (m) {
      const rootKey = foldKey(text.trim().slice(m[0].length));
      const root = TO_EN.get(rootKey) || (EN_KNOWN.has(rootKey) ? titleCaseUnicode(rootKey) : null);
      if (root && !/^(Dark|Light)\b/.test(root)) return `${mod} ${root}`;
    }
  }
  for (const [re, mod] of MOD_SUFFIX) {
    const m = re.exec(text.trim());
    if (m) {
      const root = TO_EN.get(foldKey(text.trim().slice(0, m.index)));
      if (root && !/^(Dark|Light)\b/.test(root)) return `${mod} ${root}`;
    }
  }
  return null;
}

/** Canonical English → target language word (colour / size word / modifier). Null when unknown. */
function canonicalToLang(en, lang) {
  const key = foldKey(en);
  const direct = FROM_EN[lang]?.[key];
  if (direct) return direct;
  const m = /^(dark|light) (.+)$/.exec(key);
  if (m) {
    const root = FROM_EN[lang]?.[m[2]];
    if (root) {
      const r = root;
      const dark = m[1] === 'dark';
      if (lang === 'de') return (dark ? 'Dunkel' : 'Hell') + r.toLowerCase();
      if (lang === 'nl') return (dark ? 'Donker' : 'Licht') + r.toLowerCase();
      if (lang === 'fr') return `${r} ${dark ? 'foncé' : 'clair'}`;
      if (lang === 'es') return `${r} ${dark ? 'oscuro' : 'claro'}`;
      if (lang === 'it') return `${r} ${dark ? 'scuro' : 'chiaro'}`;
    }
  }
  return null;
}

/** True for CJK text or a word/phrase from a supported non-English language. */
export function looksForeignVariant(name) {
  const s = String(name || '').trim();
  return /[\u3400-\u9fff]/.test(s) || foreignToCanonical(s) !== null;
}

/** Any variant value → canonical lowercase English, for cross-language colour/image matching. */
export function canonicalEnVariant(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  if (isUniversalSizeToken(raw)) return raw.toLowerCase();
  const paren = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(raw);
  if (paren) return `${canonicalEnVariant(paren[1])} ${canonicalEnVariant(paren[2])}`.trim();
  const en = translateVariant(raw, 'en');
  return String(en || raw).toLowerCase().replace(/grey/g, 'gray').replace(/\s+/g, ' ').trim();
}

// Option labels ------------------------------------------------------------

const DEFAULT_COLOR_LABEL = { en: 'Color', 'en-GB': 'Colour', de: 'Farbe', fr: 'Couleur', nl: 'Kleur', es: 'Color', it: 'Colore' };
const DEFAULT_SIZE_LABEL = { en: 'Size', 'en-GB': 'Size', de: 'Größe', fr: 'Taille', nl: 'Maat', es: 'Talla', it: 'Taglia' };

// [EN, de, fr, nl, es, it, ...extra source spellings]
const LABEL_ROWS = [
  ['Style', 'Stil', 'Style', 'Stijl', 'Estilo', 'Stile'],
  ['Length', 'Länge', 'Longueur', 'Lengte', 'Longitud', 'Lunghezza'],
  ['Material', 'Material', 'Matière', 'Materiaal', 'Material', 'Materiale'],
  ['Pattern', 'Muster', 'Motif', 'Patroon', 'Estampado', 'Fantasia'],
  ['Fit', 'Passform', 'Coupe', 'Pasvorm', 'Ajuste', 'Vestibilità'],
  ['Width', 'Weite', 'Largeur', 'Breedte', 'Ancho', 'Larghezza'],
  ['Model', 'Modell', 'Modèle', 'Model', 'Modelo', 'Modello'],
  ['Type', 'Typ', 'Type', 'Type', 'Tipo', 'Tipo'],
  ['Quantity', 'Menge', 'Quantité', 'Aantal', 'Cantidad', 'Quantità'],
  ['Pack', 'Set', 'Pack', 'Set', 'Pack', 'Set'],
];
const LABEL_TO_EN = new Map();
for (const row of LABEL_ROWS) for (const form of row) LABEL_TO_EN.set(foldKey(form), row[0]);
LABEL_TO_EN.set(foldKey('Set'), 'Pack'); // "Set" and "Pack" are the same axis

/** Translate a Shopify option name (Farbe → Color, Size → Größe, Länge → Length ...). */
export function translateOptionLabel(label, targetLang = 'en', storeRules = null) {
  const lang = normalizeLang(targetLang);
  const trimmed = String(label || '').trim();
  if (!trimmed) return trimmed;
  if (isColorOptionName(trimmed)) {
    const own = String(storeRules?.color_option_label || '').trim();
    return own || DEFAULT_COLOR_LABEL[lang] || DEFAULT_COLOR_LABEL.en;
  }
  if (isSizeOptionName(trimmed)) {
    const own = String(storeRules?.size_option_label || '').trim();
    return own || DEFAULT_SIZE_LABEL[lang] || DEFAULT_SIZE_LABEL.en;
  }
  const en = LABEL_TO_EN.get(foldKey(trimmed));
  if (!en) return trimmed;
  const row = LABEL_ROWS.find((r) => r[0] === en);
  if (isEnLang(lang)) return en;
  const col = ['de', 'fr', 'nl', 'es', 'it'].indexOf(lang);
  return col >= 0 ? row[col + 1] : en;
}

/** Translate "Black (Fleece-Lined)" style parenthetical modifiers. */
function translateWithParen(trimmed, lang, learnedAliases) {
  const m = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(trimmed);
  if (!m) return null;
  const base = translateVariant(m[1].trim(), lang, learnedAliases);
  const modEn = foreignToCanonical(m[2]) || (EN_KNOWN.has(foldKey(m[2])) ? titleCaseUnicode(m[2].trim()) : null);
  if (!modEn) return null;
  const mod = isEnLang(lang) ? (EN_MOD_CANON[foldKey(modEn)] || modEn) : (canonicalToLang(modEn, lang) || modEn);
  return `${base} (${mod})`;
}
const EN_MOD_CANON = { 'fleece lined': 'Fleece-Lined', lined: 'Fleece-Lined', 'fleece-lined': 'Fleece-Lined' };

/**
 * Translate a variant value (colour, size word, modifier) to the store language.
 * Learned aliases first; CN → EN → target; any supported source language → target.
 * Universal size tokens (S, XL, 38, US 8, W32 L30) are returned untouched.
 */
export function translateVariant(name, rawLang = 'en', learnedAliases = []) {
  if (!name) return name;
  const lang = normalizeLang(rawLang);
  const trimmed = stripColourWord(name);
  const lower = trimmed.toLowerCase();

  // Learned aliases always win
  for (const alias of learnedAliases || []) {
    if (alias.before && lower === alias.before.toLowerCase()) return alias.after;
  }

  if (isUniversalSizeToken(trimmed)) return trimmed;

  // Chinese → English (any target language starts from English)
  let cnEn = CN_COLOUR[trimmed] || null;
  if (!cnEn && /[\u3400-\u9fff]/.test(trimmed)) cnEn = translateCnCompound(trimmed);
  if (cnEn) {
    if (!isEnLang(lang)) {
      return englishToLang(cnEn, lang);
    }
    return cnEn;
  }

  // Parenthetical modifiers: foreign-sourced keep the brackets, 1688 English is flattened below
  if (/\(/.test(trimmed)) {
    const bracketed = translateWithParen(trimmed, lang, learnedAliases);
    const baseOnly = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(trimmed);
    const foreignSrc = baseOnly && (foreignToCanonical(baseOnly[1]) || foreignToCanonical(baseOnly[2]));
    const enSrcToForeign = baseOnly && !isEnLang(lang);
    if (bracketed && (foreignSrc || enSrcToForeign)) return bracketed;
  }

  // Foreign-language source → canonical English
  const foreign = foreignToCanonical(trimmed);
  if (foreign) {
    if (isEnLang(lang)) return EN_COLOUR_CLEANUP[foreign.toLowerCase()] || foreign;
    return canonicalToLang(foreign, lang) || englishToLang(foreign, lang);
  }

  // English compound normalizer (parenthetical modifiers from 1688 machine translate)
  if (isEnLang(lang) && /\(/.test(trimmed)) return normalizeEnCompound(trimmed);

  // English cleanup (applies to en, en-GB)
  if (isEnLang(lang)) {
    const cleaned = EN_COLOUR_CLEANUP[lower];
    if (cleaned) return cleaned;
    if (/[\s/&+,|]/.test(trimmed) && [...trimmed.matchAll(/\p{L}+/gu)].some((m) => foreignToCanonical(m[0]))) {
      const combo = translateColourCombo(trimmed, lang);
      if (combo) return combo;
    }
    if (trimmed === lower && /^[\p{L}]/u.test(trimmed)) return titleCaseUnicode(trimmed);
    return trimmed;
  }

  // English source → other language
  const enNorm = EN_COLOUR_CLEANUP[lower] || trimmed;
  const out = canonicalToLang(enNorm, lang);
  if (out) return out;
  const combo = translateColourCombo(trimmed, lang);
  if (combo) return combo;
  return enNorm;
}

const COLOUR_CANON = new Set(COLOUR_ROWS.map((r) => foldKey(r[0])));

/** One colour term (any supported language or English) → canonical English colour, or null. */
function colourTermToCanonical(term) {
  const k = foldKey(term);
  if (!k) return null;
  const cleaned = EN_COLOUR_CLEANUP[k];
  if (cleaned && COLOUR_CANON.has(foldKey(cleaned))) return cleaned;
  if (COLOUR_CANON.has(k)) return COLOUR_ROWS.find((r) => foldKey(r[0]) === k)[0];
  if (k === 'gray') return 'Grey';
  const foreign = foreignToCanonical(term);
  if (foreign) {
    const base = foldKey(foreign).replace(/^(dark|light) /, '');
    if (COLOUR_CANON.has(base)) return foreign;
  }
  return null;
}

/**
 * Two-tone / multi-colour values made only of colour words: "Black White", "Blue/Pink",
 * "Grey & Navy" → "Schwarz-Weiß", "Blau/Rosa", "Grau & Marineblau". Null unless every word
 * is a colour we know (garments and other words go to the model instead).
 */
function translateColourCombo(text, lang) {
  const tokens = String(text || '').trim().split(/(\s*[/&+,|]\s*|\s+-\s+|\s+(?:and|und|et|en|y|e)\s+|\s+)/i);
  const words = tokens.filter((_, i) => i % 2 === 0);
  const seps = tokens.filter((_, i) => i % 2 === 1);
  if (words.length < 2 || words.some((w) => !w)) return null;
  const out = [];
  const outSeps = [];
  let i = 0;
  while (i < words.length) {
    let hit = null;
    // Longest match first, across spaces only ("Navy Blue", "Light Grey").
    for (let n = Math.min(3, words.length - i); n >= 1 && !hit; n -= 1) {
      if (n > 1 && seps.slice(i, i + n - 1).some((sp) => sp.trim())) continue;
      const canon = colourTermToCanonical(words.slice(i, i + n).join(' '));
      if (canon) hit = { canon, n };
    }
    if (!hit) return null;
    out.push(isEnLang(lang) ? hit.canon : (canonicalToLang(hit.canon, lang) || null));
    if (!out[out.length - 1]) return null;
    i += hit.n;
    if (i < words.length) {
      const sep = seps[i - 1];
      const plain = !sep.trim();
      outSeps.push(plain ? ((lang === 'de' || lang === 'nl') ? '-' : ' ') : (/^\s+\S+\s+$/.test(sep) && /[a-z]/i.test(sep) ? sep : sep.trim() === '/' ? '/' : ` ${sep.trim()} `));
    }
  }
  if (out.length < 2) return null;
  const joined = out.reduce((acc, w, idx) => (idx ? acc + outSeps[idx - 1] + w : w), '');
  return joined === String(text).trim() ? null : joined;
}

function englishToLang(en, lang) {
  return canonicalToLang(EN_COLOUR_CLEANUP[String(en).toLowerCase()] || en, lang) || en;
}

// ---------------------------------------------------------------------------
// Shoe size conversion charts
// ---------------------------------------------------------------------------

/** Women's shoe size conversion data. */
const WOMEN_SIZES = [
  { eu: 35, uk: 2.5, us: 5 },
  { eu: 35.5, uk: 3, us: 5.5 },
  { eu: 36, uk: 3.5, us: 6 },
  { eu: 37, uk: 4, us: 6.5 },
  { eu: 37.5, uk: 4.5, us: 7 },
  { eu: 38, uk: 5, us: 7.5 },
  { eu: 38.5, uk: 5.5, us: 8 },
  { eu: 39, uk: 6, us: 8.5 },
  { eu: 40, uk: 6.5, us: 9 },
  { eu: 41, uk: 7.5, us: 9.5 },
  { eu: 42, uk: 8, us: 10 },
  { eu: 43, uk: 9, us: 11 },
];

/** Men's shoe size conversion data. */
const MEN_SIZES = [
  { eu: 39, uk: 5.5, us: 6.5 },
  { eu: 40, uk: 6, us: 7 },
  { eu: 41, uk: 7, us: 8 },
  { eu: 42, uk: 7.5, us: 8.5 },
  { eu: 42.5, uk: 8, us: 9 },
  { eu: 43, uk: 8.5, us: 9.5 },
  { eu: 44, uk: 9.5, us: 10.5 },
  { eu: 45, uk: 10.5, us: 11.5 },
  { eu: 46, uk: 11, us: 12 },
  { eu: 47, uk: 12, us: 13 },
];

/**
 * Build a shoe size conversion table.
 * @param {number[]} sizes - EU sizes from the supplier
 * @param {'EU'|'UK'|'US'} from - source system (almost always EU from 1688)
 * @param {'EU'|'UK'|'US'} to - store's size_system
 * @param {'women'|'men'} gender
 * @returns {{ headers: string[], rows: (string|number)[][] }}
 */
export function shoeChart(sizes, from = 'EU', to = 'US', gender = 'women') {
  const table = gender === 'men' ? MEN_SIZES : WOMEN_SIZES;
  const systems = ['EU', 'UK', 'US'];
  // Store's system first, then the rest
  const ordered = [to, ...systems.filter((s) => s !== to)];

  const rows = [];
  for (const size of sizes) {
    const num = Number(size);
    if (!Number.isFinite(num)) continue;
    const match = table.find((r) => r[from.toLowerCase()] === num);
    if (!match) {
      // Best effort: include the source size, blanks for others
      const row = ordered.map((s) => (s === from ? num : '—'));
      rows.push(row);
    } else {
      rows.push(ordered.map((s) => match[s.toLowerCase()]));
    }
  }

  return { headers: ordered, rows };
}

// ---------------------------------------------------------------------------
// V2 SKU helpers
// ---------------------------------------------------------------------------

/**
 * Product-level SKU from 1688 offer ID.
 * @param {string} offerId - e.g. "738291456"
 * @returns {string}
 */
export function productSku(offerId) {
  return String(offerId || '').trim();
}

/**
 * Variant-level SKU.
 * @param {string} offerId
 * @param {string|null} supplierSkuId - from the supplier if known
 * @param {number} index - 1-based fallback
 * @returns {string}
 */
export function variantSku(offerId, supplierSkuId, index = 1) {
  const base = productSku(offerId);
  if (!base) return '';
  if (supplierSkuId && String(supplierSkuId).trim()) {
    return `${base}-${String(supplierSkuId).trim()}`;
  }
  return `${base}-${index}`;
}

/**
 * Spy SKU for competitor items without a 1688 source.
 * @param {string} domain - short domain, e.g. "competitor-store.com"
 * @param {string} handle - product handle
 * @returns {string}
 */
export function spySku(domain, handle) {
  const short = String(domain || '').replace(/^www\./, '').split('.')[0] || 'spy';
  const hash = simpleHash(String(handle || ''));
  return `SPY-${short}-${hash}`;
}

/** Simple 6-char hex hash for spy SKUs. */
function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(16).padStart(6, '0').slice(0, 6);
}

/**
 * Metafields for a v2 Shopify product.
 * @param {string} offerId
 * @param {string} supplierUrl
 * @returns {Array<{namespace: string, key: string, value: string, type: string}>}
 */
export function v2Metafields(offerId, supplierUrl) {
  const fields = [];
  if (offerId) {
    fields.push({ namespace: 'moar', key: 'offer_id', value: String(offerId), type: 'single_line_text_field' });
  }
  if (supplierUrl) {
    fields.push({ namespace: 'moar', key: 'supplier_url', value: String(supplierUrl), type: 'url' });
  }
  return fields;
}

// ---------------------------------------------------------------------------
// R93 — whole-payload translation (labels + values + combos + colour renames)
// ---------------------------------------------------------------------------

/** Store language from store_rules.language, then the stores row, then 'en'. */
export function resolveStoreLang(db, storeSlug, storeRow = null) {
  let rules = null;
  try { rules = db?.prepare('SELECT language FROM store_rules WHERE store_slug=?').get(storeSlug); } catch { rules = null; }
  return normalizeLang(rules?.language || storeRow?.language || 'en');
}

function isKnownOptionLabel(label) {
  return isColorOptionName(label) || isSizeOptionName(label) || LABEL_TO_EN.has(foldKey(label));
}

/** True when a value is made of words we know (any supported language) or is a universal code. */
function isKnownVariantWord(value) {
  const raw = String(value || '').trim();
  if (!raw || isUniversalSizeToken(raw) || !/\p{L}/u.test(raw)) return true;
  if (foreignToCanonical(raw)) return true;
  const key = foldKey(raw);
  if (EN_KNOWN.has(key) || EN_COLOUR_CLEANUP[raw.toLowerCase()]) return true;
  if (/[\u3400-\u9fff]/.test(raw)) return true; // CJK is handled (or flagged) elsewhere
  const words = key.replace(/[()]/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => EN_KNOWN.has(w) || TO_EN.has(w) || isUniversalSizeToken(w)
    || /^(?:and|with|plus|in|of|the|lined|pack|set|x?\d+)$/.test(w));
}

/**
 * Keep a translated colour name unique inside its option. When another supplier colour
 * already holds the name, an English store keeps this value's own Latin name
 * ("Military Green" next to "Green"); otherwise it gets a number ("Green 2").
 */
function uniqueColourName(next, raw, claimed, lang) {
  const holder = claimed.get(String(next).toLowerCase());
  if (holder == null || holder === raw) return next;
  if (isEnLang(lang) && !/[\u3400-\u9fff]/.test(raw)) {
    const own = titleCaseUnicode(stripColourWord(raw).replace(/\s+/g, ' ').trim());
    const ownHolder = own ? claimed.get(own.toLowerCase()) : undefined;
    if (own && (ownHolder == null || ownHolder === raw)) return own;
  }
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${next} ${n}`;
    const h = claimed.get(candidate.toLowerCase());
    if (h == null || h === raw) return candidate;
  }
  return next;
}

/**
 * Before any translation: when two different supplier colours would translate to the same
 * store name (军绿 and 绿色 → Green, Charcoal and 深灰 → Dark Grey), rename the later one
 * to "<name> 2" in the option values and in its variant rows. A value that already is its
 * own translation (a real "Green") keeps the name. Every later step translates "Green 2"
 * to itself, so the two colours stay separate: review can delete one without the other,
 * each keeps its own supplier photo, and Shopify gets both.
 * @returns {Array<{ from: string, to: string }>} the renames made
 */
export function disambiguateColourValues(payload, rawLang = 'en') {
  const lang = normalizeLang(rawLang);
  const opts = Array.isArray(payload?.shopifyOptions) ? payload.shopifyOptions : [];
  const idx = opts.findIndex((o) => isColorOptionName(String(o?.name || '')));
  if (idx < 0) return [];
  const values = (opts[idx].values || []).map((v) => entryName(v).trim());
  const counts = new Map();
  for (const n of values) if (n) counts.set(n, (counts.get(n) || 0) + 1);
  const target = (n) => String(translateVariant(n, lang) || n).trim();
  const claimed = new Map(); // translated name (lower) → raw
  // Values that are already their own translation claim their names first.
  for (const n of values) {
    if (!n || counts.get(n) > 1) continue;
    const t = target(n);
    if (t.toLowerCase() === n.toLowerCase() && !claimed.has(t.toLowerCase())) claimed.set(t.toLowerCase(), n);
  }
  // Only rename a value whose variant rows can be found by name (else rows and value would split).
  const combos = Array.isArray(payload.variantCombinations) ? payload.variantCombinations : [];
  const rowNames = new Set(combos.map((c) => String((c?.optionValues || [])[idx] ?? '').trim()));
  const renames = [];
  for (const n of values) {
    if (!n || counts.get(n) > 1) continue; // identical supplier names: rows can't be told apart
    if (combos.length && !rowNames.has(n)) { claimed.set(target(n).toLowerCase(), claimed.get(target(n).toLowerCase()) ?? n); continue; }
    const t = target(n);
    const holder = claimed.get(t.toLowerCase());
    if (holder == null || holder === n) { claimed.set(t.toLowerCase(), n); continue; }
    let next = '';
    for (let k = 2; k < 100 && !next; k += 1) {
      const candidate = `${t} ${k}`;
      if (!claimed.has(candidate.toLowerCase()) && !counts.has(candidate) && target(candidate) === candidate) next = candidate;
    }
    if (!next) continue;
    claimed.set(next.toLowerCase(), n);
    renames.push({ from: n, to: next });
  }
  if (!renames.length) return renames;
  const byRaw = new Map(renames.map((r) => [r.from, r.to]));
  for (const v of opts[idx].values || []) {
    const to = byRaw.get(entryName(v).trim());
    if (!to) continue;
    if (v && typeof v === 'object') {
      v.name = to;
      v.value = to;
      if (v.display != null) v.display = to;
    }
  }
  if (typeof opts[idx].values?.[0] === 'string') opts[idx].values = opts[idx].values.map((v) => byRaw.get(String(v).trim()) || v);
  for (const combo of payload.variantCombinations || []) {
    const parts = Array.isArray(combo.optionValues) ? [...combo.optionValues] : null;
    if (!parts) continue;
    const to = byRaw.get(String(parts[idx] ?? '').trim());
    if (!to) continue;
    parts[idx] = to;
    combo.optionValues = parts;
    if (Array.isArray(combo.displayValues) && combo.displayValues.length > idx) {
      const shown = [...combo.displayValues];
      shown[idx] = to;
      combo.displayValues = shown;
    }
    combo.label = parts.filter(Boolean).join(' / ');
  }
  return renames;
}

const entryName = (v) => (typeof v === 'string' ? v : String(v?.name ?? v?.value ?? ''));
function setEntryName(v, name) {
  if (v && typeof v === 'object') {
    if (v.name != null) v.name = name;
    if (v.value != null || v.name == null) v.value = name;
  }
}

// Words that are already correct in each target language (every listed form, split into words).
const TARGET_WORDS = (() => {
  const sets = Object.fromEntries(LANG_COLS.map((l) => [l, new Set()]));
  const add = (lang, form) => {
    for (const w of foldKey(form).split(/[^\p{L}]+/u)) if (w) sets[lang].add(w);
  };
  for (const row of [...COLOUR_ROWS, ...SIZE_WORD_ROWS, ...MODIFIER_ROWS, ...GARMENT_ROWS]) {
    LANG_COLS.forEach((lang, i) => { for (const form of row[i + 1] || []) add(lang, form); });
  }
  for (const row of LABEL_ROWS) LANG_COLS.forEach((lang, i) => add(lang, row[i + 1]));
  for (const v of Object.values(DE_COLOUR)) add('de', v);
  return sets;
})();

// Codes and units that read the same in every language.
const NEUTRAL_WORD_RE = /^(?:x{0,3}s|m|x{0,4}l|\d*xl|os|cm|mm|kg|g|lb|lbs|in|us|uk|eu|cn|fr|it|au|jp|w|y|no|nr|ml|pcs)$/i;

/**
 * True when a value the dictionary left unchanged still needs the model: Chinese text, or
 * (non-English stores) any word that is not already in the store language.
 */
function needsModelTranslation(raw, lang, isSize) {
  const s = String(raw || '').trim();
  if (!s || !/\p{L}/u.test(s) || isUniversalSizeToken(s)) return false;
  if (/[\u3400-\u9fff]/.test(s)) return true;
  if (isEnLang(lang)) return !isSize && !isKnownVariantWord(s);
  if (foreignToCanonical(s)) return false; // already a target-language word ("Hellkaffee")
  const words = foldKey(s).split(/[^\p{L}\d]+/u).filter((w) => w && /\p{L}/u.test(w));
  const known = TARGET_WORDS[lang] || new Set();
  const open = words.filter((w) => !known.has(w) && !NEUTRAL_WORD_RE.test(w) && !/^\d/.test(w));
  if (!open.length) return false;
  // Size values: only real words ("Years", "Petite") need it, not codes like "XL/2XL".
  return isSize ? open.some((w) => w.length >= 3) : true;
}

/**
 * Translate every option label and value of an import payload into the store language,
 * keeping combos, colour renames and cleaned colours in step so thumbnails stay linked.
 * @returns {{ changed: boolean, unresolvedLabels: string[], unresolvedValues: string[] }}
 */
export function translatePayloadOptions(payload, { lang: rawLang = 'en', storeRules = null, learnedAliases = [], aiTranslations = null } = {}) {
  const lang = normalizeLang(rawLang);
  const result = { changed: false, unresolvedLabels: [], unresolvedValues: [] };
  const opts = Array.isArray(payload?.shopifyOptions) ? payload.shopifyOptions : [];
  if (!opts.length) return result;
  const unresolvedL = new Set();
  const unresolvedV = new Set();
  const perOption = []; // index → Map(raw → translated)
  const colourMap = new Map();

  opts.forEach((opt, idx) => {
    const oldLabel = String(opt?.name || '').trim();
    const isColour = isColorOptionName(oldLabel);
    const isSize = isSizeOptionName(oldLabel);
    const aiLabel = aiTranslations?.labels?.[oldLabel];
    const label = aiLabel || translateOptionLabel(oldLabel, lang, storeRules);
    if (label && label !== opt.name) { opt.name = label; result.changed = true; }
    if (oldLabel && !aiLabel && !isKnownOptionLabel(oldLabel) && /\p{L}/u.test(oldLabel)) unresolvedL.add(oldLabel);

    const map = new Map();
    const colourAxis = isColour || isColorOptionName(label || '');
    // Colour names a value already took (lower case → raw). Two different supplier colours
    // must never end up with one name: review would merge them (deleting one deletes both)
    // and the Shopify push would drop one as a duplicate.
    const claimed = new Map();
    if (colourAxis) {
      for (const entry of opt.values || []) {
        const raw = entryName(entry).trim();
        if (raw) claimed.set(raw.toLowerCase(), raw);
      }
    }
    opt.values = (opt.values || []).map((entry) => {
      const raw = entryName(entry).trim();
      if (!raw) return entry;
      let next = aiTranslations?.values?.[raw];
      if (!next) next = isUniversalSizeToken(raw) ? raw : translateVariant(raw, lang, learnedAliases);
      next = next || raw;
      if (colourAxis) {
        next = uniqueColourName(next, raw, claimed, lang);
        claimed.set(next.toLowerCase(), raw);
      }
      map.set(raw, next);
      if (next !== raw) {
        result.changed = true;
        if (isColour) colourMap.set(raw, next);
        if (typeof entry === 'string') return next;
        setEntryName(entry, next);
      } else if (!aiTranslations?.values?.[raw] && needsModelTranslation(raw, lang, isSize)) {
        unresolvedV.add(raw);
      }
      return entry;
    });
    perOption[idx] = map;
  });

  for (const combo of payload.variantCombinations || []) {
    if (!Array.isArray(combo.optionValues)) continue;
    combo.optionValues = combo.optionValues.map((part, i) => {
      const raw = String(part ?? '').trim();
      return perOption[i]?.get(raw) ?? part;
    });
    combo.label = combo.optionValues.join(' / ');
  }

  if (colourMap.size) {
    const renames = payload._colourRenames && typeof payload._colourRenames === 'object' ? payload._colourRenames : {};
    for (const [raw, next] of colourMap) if (!(raw in renames)) renames[raw] = next;
    // An older rename that still points at a source-language name follows the translation.
    for (const [from, to] of Object.entries(renames)) {
      const moved = colourMap.get(to);
      if (moved) renames[from] = moved;
    }
    payload._colourRenames = renames;
    if (Array.isArray(payload._cleanedColours)) {
      payload._cleanedColours = payload._cleanedColours.map((n) => colourMap.get(String(n).trim()) || n);
    }
  }

  result.unresolvedLabels = [...unresolvedL];
  result.unresolvedValues = [...unresolvedV];
  return result;
}

/**
 * Cross-store clone: translate a copy of the scraped payload for the destination store.
 * Clones the option arrays first so one source can feed several stores without bleed-through.
 */
export function translateScrapedForStore(scraped, db, destStore) {
  if (!scraped || !Array.isArray(scraped.shopifyOptions)) return { changed: false };
  let storeRules = null;
  try { storeRules = db.prepare('SELECT language, color_option_label, size_option_label FROM store_rules WHERE store_slug=?').get(destStore?.slug); } catch { storeRules = null; }
  const lang = normalizeLang(storeRules?.language || destStore?.language || 'en');
  scraped.shopifyOptions = structuredClone(scraped.shopifyOptions);
  if (Array.isArray(scraped.variantCombinations)) scraped.variantCombinations = structuredClone(scraped.variantCombinations);
  if (scraped._colourRenames) scraped._colourRenames = { ...scraped._colourRenames };
  if (Array.isArray(scraped._cleanedColours)) scraped._cleanedColours = [...scraped._cleanedColours];
  return translatePayloadOptions(scraped, { lang, storeRules });
}
