// R107: history from the owner's Google Sheets P&L (read 2026-12-22).
// Only the hand-entered inputs are kept (Revenue, Refunds, Google Ads CAD, Shop
// revenue / ads, BuckyDrop top-ups, CPC CAD, ACTION). Every formula column is
// recomputed by the desk. Live snapshots win over these on the same day, and
// the desk shows the difference so the old numbers can be reconciled.
//
// Daily row: [day, revenue, refunds, gadsCad, shopRev, shopAds, topupUsd, cpcCad, action]
// Weekly-block row (Aug/Sep tabs only had the weekly grid): [day, revenue, gadsCad, action]

export const SEED_VERSION = 'sheets-2026-12-22';

const HOUSE_DEC = [
  [1, 228.55, null, 143.75, null, null, null, 0.96],
  [2, 219.97, null, 167.56, null, null, 497.11, 1.04],
  [3, 314.96, null, 118.81, null, null, null, 1.01],
  [4, 169.98, null, 122.82, 141.74, 30, null, 0.95],
  [5, 475.44, null, 139.68, null, null, null, 0.94],
  [6, 291.96, null, 152.76, null, null, 497.11, 0.79],
  [7, 247.94, null, 147.29, null, null, null, 0.76],
  [8, 314.97, null, 127.47, null, null, null, 0.85],
  [9, 466.91, null, 223.56, null, null, 496.15, 1.06],
  [10, 404.94, null, 202.94, null, null, null, 1.07],
  [11, 138.98, null, 236.13, null, null, 330.7, 1.02],
  [12, 848.92, null, 251.99, null, null, null, 1.15],
  [13, 250.95, null, 236.65, null, null, null, 0.94],
  [14, 343.17, null, 211.17, 199.85, 60, null, 1.03],
  [15, 592.2, null, 220.19, null, null, 734.95, 1.24],
  [16, 190.96, 89.99, 219.36, 54.99, 30, null, 0.97],
  [17, 0, null, 222.49, 74.88, 30, null, 1.14],
  [18, 226.18, null, 254.11, null, null, 63.49, 1.06],
  [19, 74.99, null, 148.58, null, null, 411.18, 1.07],
  [20, 347.94, 206.99, 132.57, null, null, null, 0.94],
];

const HOUSE_NOV = [
  [1, 192.96, null, 162.0, 89.99, 35, null, 0.79],
  [2, 159.99, null, 92.96, null, null, null, 0.65, '145>120'],
  [3, 239.97, null, 173.64, 135.82, 40, 330.85, 1.2],
  [4, 79.99, null, 129.95, 125.17, 57.15, null, 0.86],
  [5, 54.99, null, 61.3, null, null, null, 0.69, '120>65'],
  [6, 0, null, 81.11, null, null, null, 0.84],
  [7, 234.97, null, 78.5, 67.58, 35, 331.24, 0.63],
  [8, 399.94, null, 155.0, null, null, null, 0.93, '65>125'],
  [9, 49.99, null, 106.25, null, null, null, 0.73],
  [10, 252.96, null, 153.7, 59.39, 30, null, 0.84],
  [11, 0, null, 125.28, null, null, null, null],
  [12, 510.44, null, 147.33, null, null, 496.82, 0.8],
  [13, 274.96, null, 150.86, 64.19, 30, null, 0.97],
  [14, 229.97, null, 145.43, null, null, null, 0.75],
  [15, 1105.65, null, 277.48, null, null, 496.61, 1.15],
  [16, 358.97, null, 256.82, null, null, null, 0.98],
  [17, 69.99, null, 238.1, 146.34, 60, null, 1.02],
  [18, 257.98, null, 194.98, null, null, null, 1.09],
  [19, 104.98, null, 159.17, null, null, null, 0.96],
  [20, 244.97, null, 150.42, null, null, 496.35, 0.98],
  [21, 379.99, null, 189.82, null, null, null, 0.95],
  [22, 136.99, null, 167.16, null, null, null, 0.9],
  [23, 0, null, 85.95, null, null, null, 0.78],
  [24, 428.96, null, 154.05, 161.35, 60, 497.48, 1.13],
  [25, 209.98, null, 138.3, null, null, null, 1.09],
  [26, 344.97, null, 191.6, null, null, null, 1.04],
  [27, 1024.84, null, 359.14, null, null, 497.38, 1.09],
  [28, 464.97, null, 295.24, null, null, null, 1.23],
  [29, 522.93, null, 371.74, null, null, 497.91, 1.34],
  [30, 424.94, null, 192.36, null, null, null, 0.98],
];

const HOUSE_OCT = [
  [1, 169.98, null, 127.88, null, null, null, 0.79],
  [2, 204.97, null, 110.0, null, null, null, 0.86],
  [3, 172.99, null, 177.97, null, null, null, 0.95, '130>160'],
  [4, 94.99, null, 189.78, null, null, null, 0.77],
  [5, 54.99, null, 110.59, null, null, null, 0.77],
  [6, 94.98, null, 125.09, null, null, null, 0.79],
  [7, 82.98, null, 160.29, null, null, 329.1, 0.84],
  [8, 110.96, null, 90.58, null, null, null, 0.85, 'RESTART'],
  [9, 281.96, null, 87.55, null, null, null, 0.68],
  [10, 52.98, null, 100.11, null, null, null, 0.77],
  [11, 239.94, null, 90.86, null, null, 329.97, 0.87],
  [12, 276.96, null, 97.66, null, null, null, 0.96],
  [13, 110.96, null, 91.16, null, null, null, 0.93],
  [14, 105.96, null, 98.76, null, null, null, 0.8, 'BOOSTER'],
  [15, 54.99, null, 93.25, null, null, null, 0.87],
  [16, 0, null, 83.86, null, null, null, 0.78],
  [17, 0, null, 120.0, null, null, null, 1.2],
  [18, 140.25, null, 98.52, null, null, 165.18, 1.03],
  [19, 54.99, null, 83.03, null, null, null, 0.66],
  [20, 94.98, null, 97.49, null, null, null, 0.68, '90>70'],
  [21, 139.97, null, 74.25, null, null, 165.61, 0.56],
  [22, 97.97, null, 73.41, null, null, null, 0.68],
  [23, 503.98, null, 76.5, null, null, null, 0.72],
  [24, 301.47, null, 87.26, 52.99, 21.2, 331, 0.61],
  [25, 259.96, null, 229.65, null, null, null, 0.88, '70>200'],
  [26, 39.99, null, 190.94, 81.08, 14.84, null, 0.93],
  [27, 242.95, null, 197.97, null, null, null, 0.95],
  [28, 295.94, null, 181.0, null, null, null, 0.89],
  [29, 434.48, null, 140.67, 117.2, 35, 497.52, 0.92, '200>145'],
  [30, 0, 59.99, 158.28, 90.83, 35, null, 0.9],
  [31, 169.97, null, 145.8, 84.99, 35, null, 0.84],
];

const HOUSE_SEP_WEEKLY = [
  [7, 0, 420.0, 'ERROR'], [8, 0, 20.4], [9, 89.25, 8.83], [10, 0, 48.55, '20>50'], [11, 0, 42.83],
  [12, 104.98, 65.39], [13, 243.99, 50.23], [14, 0, 89.74, '50>90'], [15, 285.93, 95.96], [16, 135.96, 87.53],
  [17, 139.6, 75.44], [18, 129.97, 117.47, '90>120'], [19, 0, 123.46], [20, 243.47, 130.57], [21, 114.98, 126.0],
  [22, 0, 102.0, '120>100'], [23, 239.97, 92.54], [24, 59.99, 96.8], [25, 99.0, 105.93], [26, 49.99, 128.24, '100>130'],
  [27, 269.97, 149.32], [28, 130.99, 92.7], [29, 115.98, 132.64], [30, 287.47, 141.14],
];

const HOUSE_AUG_WEEKLY = [
  [1, 192.91, 168.59, '140>160'], [2, 136.94, 168.55], [3, 258.88, 145.21], [4, 787.41, 141.17],
  [5, 396.41, 216.09, '160>210'], [6, 219.95, 197.66], [7, 323.86, 211.43], [8, 60.97, 248.55], [9, 171.93, 228.38],
  [10, 371.87, 180.09], [11, 288.89, 209.36], [12, 174.92, 227.15], [13, 345.63, 191.89], [14, 197.91, 239.22],
  [15, 316.88, 227.0], [16, 642.81, 207.0],
];

// Adler Bay (GBP). Dec 1 revenue and all of Dec 16 were blank in the sheet.
const BAY_DEC = [
  [1, null, null, 48.21, null, null, null, 0.6],
  [2, 139.97, 0, 71.96, null, null, null, 0.91],
  [3, 0, 0, 73.14, null, null, null, 0.72],
  [4, 0, 0, 62.56, null, null, null, 0.73],
  [5, 0, 0, 47.01, null, null, null, 0.84],
  [6, 0, 0, 36.36, null, null, null, 0.32],
  [7, 0, 0, 43.5, null, null, null, 0.41],
  [8, 119.98, 0, 48.41, null, null, null, 0.53],
  [9, 85.98, 0, 45.63, null, null, null, 0.59],
  [10, 87.97, null, 53.98, null, null, null, 0.5],
  [11, 149.97, null, 115.26, null, null, null, 0.84],
  [12, 69.99, null, 87.28, null, null, null, 0.92],
  [13, 76.98, null, 89.27, null, null, null, 0.71],
  [14, 46.99, null, 57.84, null, null, null, 0.59],
  [15, 0, null, 60.77, null, null, null, 0.63],
  [17, 37.99, null, 53.51, null, null, null, 0.42],
  [18, 35.99, null, 61.35, null, null, null, 0.44],
  [19, 64.99, null, 32.76, null, null, null, 0.51],
  [20, 44.99, null, 61.41, null, null, null, 0.52],
];

const pad = (n) => String(n).padStart(2, '0');

function daily(month, rows) {
  return rows.map(([d, revenue, refunds, gads_ads, shop_rev, shop_ads, topup, cpc_ads, action]) => ({
    date: `${month}-${pad(d)}`, revenue, refunds, gads_ads, shop_rev, shop_ads, topup, cpc_ads, action: action || '',
  }));
}
function weekly(month, rows) {
  return rows.map(([d, revenue, gads_ads, action]) => ({ date: `${month}-${pad(d)}`, revenue, gads_ads, action: action || '' }));
}

/** Seed rows per store. `topupShared` marks December, when one BuckyDrop pool paid for both stores. */
export const SHEET_SEED = {
  'adler-house': {
    currency: 'USD',
    fx: { '2026-08': 0.72, '2026-09': 0.71, '2026-10': 0.71, '2026-11': 0.71, '2026-12': 0.71 },
    topupShared: ['2026-12'],
    days: [
      ...weekly('2026-08', HOUSE_AUG_WEEKLY),
      ...weekly('2026-09', HOUSE_SEP_WEEKLY),
      ...daily('2026-10', HOUSE_OCT),
      ...daily('2026-11', HOUSE_NOV),
      ...daily('2026-12', HOUSE_DEC),
    ],
  },
  'adler-bay': {
    currency: 'GBP',
    fx: { '2026-12': 0.5371 },
    topupShared: [],
    days: daily('2026-12', BAY_DEC),
  },
};
