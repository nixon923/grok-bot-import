/**
 * R20: after a crop (including "Crop all") the editor must open the ORIGINAL picture,
 * because the saved crop_box is a fraction of the original.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cropEditorSrc, cropImageSrc } from '../server/importv2/imageProxy.js';

const ORIGINAL = 'https://cbu01.alicdn.com/img/ibank/a.jpg';

describe('cropEditorSrc', () => {
  it('uncropped images open as before', () => {
    const img = { id: 'a', url: ORIGINAL, source_url: ORIGINAL };
    assert.equal(cropEditorSrc(img, 'J1'), cropImageSrc(img, 'J1'));
  });

  it('a cropped supplier image reopens on the original, not the cropped file', () => {
    const img = {
      id: 'a', url: ORIGINAL, source_url: ORIGINAL, filename: 'a.jpg',
      pipeline_url: '/m/pipeline/J1/a.jpg?v=1', crop_box: { left: 0.1, top: 0, width: 0.8, height: 1 },
    };
    assert.equal(cropImageSrc(img, 'J1'), '/m/pipeline/J1/a.jpg?v=1');
    assert.equal(cropEditorSrc(img, 'J1'), `/img?u=${encodeURIComponent(ORIGINAL)}`);
  });

  it('a Crop all result without source_url falls back to the untouched url', () => {
    const img = {
      id: 'a', url: ORIGINAL, filename: 'a.jpg',
      pipeline_url: '/m/pipeline/J1/a.jpg?v=2', crop_box: { left: 0, top: 0.1, width: 1, height: 0.8 },
    };
    assert.equal(cropEditorSrc(img, 'J1'), `/img?u=${encodeURIComponent(ORIGINAL)}`);
  });

  it('a generated photo reopens on its original /m/ token', () => {
    const token = 'a'.repeat(24);
    const img = {
      id: token, url: `/m/pipeline/J1/g.jpg?v=3`, source_url: `/m/${token}`, filename: 'g.jpg',
      pipeline_url: '/m/pipeline/J1/g.jpg?v=3', crop_box: { left: 0, top: 0, width: 0.9, height: 0.9 },
    };
    assert.equal(cropEditorSrc(img, 'J1'), `/m/${token}`);
  });

  it('keeps the cropped file when the original is unknown', () => {
    const img = {
      id: 'a', url: '/m/pipeline/J1/a.jpg?v=1', filename: 'a.jpg',
      pipeline_url: '/m/pipeline/J1/a.jpg?v=1', crop_box: { left: 0, top: 0, width: 1, height: 1 },
    };
    assert.equal(cropEditorSrc(img, 'J1'), '/m/pipeline/J1/a.jpg?v=1');
  });
});
