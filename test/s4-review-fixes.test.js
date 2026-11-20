import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { migrateBottomPaths } from '../server/importv2/schema.js';
import { isDeniedBrand, generateBrandName } from '../server/importv2/brandName.js';
import { deriveProductType } from '../server/importv2/categories.js';

const require = createRequire(import.meta.url);

describe('S4 review fixes', () => {
  it('merges WOMEN>BOTTOM into WOMEN>BOTTOMS when both exist (PK-safe, idempotent)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4-bottom-'));
    const db = openDatabase({ dataDir: dir });
    const stamp = '2099-01-01T00:00:00.000Z';
    db.prepare("INSERT OR REPLACE INTO image_categories (path,label,base_prompt,placeholder,sort_order,updated_at) VALUES ('WOMEN>BOTTOM','Bottom','USER EDITED',0,0,?)").run(stamp);
    db.prepare("INSERT INTO image_backgrounds (id,category_path,name,body,sort_order,updated_at) VALUES ('bg_s4','WOMEN>BOTTOM','STREET','street body',0,?)").run(stamp);
    migrateBottomPaths(db);
    migrateBottomPaths(db);
    const singles = db.prepare("SELECT path FROM image_categories WHERE path LIKE '%>BOTTOM'").all();
    assert.equal(singles.length, 0);
    const plural = db.prepare("SELECT * FROM image_categories WHERE path='WOMEN>BOTTOMS'").get();
    assert.equal(plural.base_prompt, 'USER EDITED');
    assert.equal(db.prepare("SELECT category_path FROM image_backgrounds WHERE id='bg_s4'").get().category_path, 'WOMEN>BOTTOMS');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM image_backgrounds WHERE category_path LIKE '%>BOTTOM'").get().n, 0);
    db.close();
  });

  it('treats a legacy BOTTOM tag as BOTTOMS', () => {
    assert.equal(deriveProductType(['WOMEN', 'BOTTOM']), 'WOMEN>BOTTOMS');
  });

  it('brand denylist is accent-insensitive and blocks real brands in the name lists', () => {
    for (const n of ['Céline', 'Laurent', 'Zara', 'Sézane', 'Manon']) assert.ok(isDeniedBrand(n), n);
    for (let i = 0; i < 300; i++) {
      const name = generateBrandName({ gender: i % 2 ? 'men' : 'women' });
      assert.ok(!isDeniedBrand(name), name);
      assert.ok(!/\s/.test(name));
    }
  });

  it('plugin tag chips map any tags to the fixed list only', () => {
    require('../extension-brandr/import-dock-tags.js');
    const T = globalThis.ImportDockTags;
    assert.equal(T.toFixedCategory(['WOMEN', 'HEELS']), 'WOMEN>SHOES');
    assert.equal(T.toFixedCategory(['MEN', 'BOTTOM']), 'MEN>BOTTOMS');
    assert.equal(T.toFixedCategory(['WOMEN', 'TOPS']), 'WOMEN>CLOTHING');
    assert.equal(T.toFixedCategory(['HOME']), 'HOME');
    assert.ok(!T.FIXED_CATEGORIES.some((c) => /NICHE|KIDS|BEAUTY|>BOTTOM$/.test(c)));
  });
});
