import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeGallerySlots, reorderImageIds, stableImageKey } from '../server/importv2/galleryReorder.js';

describe('stableImageKey', () => {
  it('returns id when present', () => {
    assert.equal(stableImageKey({ id: 'abc', url: 'http://x/m/deadbeef1234567890ab' }), 'abc');
  });
  it('extracts hash token from URL', () => {
    assert.equal(stableImageKey({ url: 'http://x/m/deadbeef1234567890abcdef' }), 'deadbeef1234567890abcdef');
  });
  it('falls back to full URL', () => {
    assert.equal(stableImageKey({ url: 'http://example.com/img.jpg' }), 'http://example.com/img.jpg');
  });
  it('returns empty for null/undefined', () => {
    assert.equal(stableImageKey(null), '');
    assert.equal(stableImageKey(undefined), '');
  });
});

const IMAGES = [
  { id: 'img-a', url: 'http://x/a.jpg' },
  { id: 'img-b', url: 'http://x/b.jpg' },
  { id: 'img-c', url: 'http://x/c.jpg' },
  { id: 'img-d', url: 'http://x/d.jpg' },
];

describe('computeGallerySlots', () => {
  it('returns all tiles when not dragging', () => {
    const slots = computeGallerySlots(IMAGES, null, null);
    assert.equal(slots.length, 4);
    assert.ok(slots.every((s) => s.kind === 'tile'));
    assert.deepEqual(slots.map((s) => s.id), ['img-a', 'img-b', 'img-c', 'img-d']);
  });

  it('shows placeholder at drag source during drag', () => {
    const slots = computeGallerySlots(IMAGES, 'img-b', 'img-d');
    const ph = slots.find((s) => s.kind === 'placeholder');
    assert.ok(ph, 'should have exactly one placeholder');
    assert.equal(ph.id, 'img-b');
    // Only one placeholder
    assert.equal(slots.filter((s) => s.kind === 'placeholder').length, 1);
  });

  it('moves dragged item to target position in preview', () => {
    // Drag img-a to img-c position → order should be [b, c, a(ph), d]
    const slots = computeGallerySlots(IMAGES, 'img-a', 'img-c');
    const ids = slots.map((s) => s.id);
    assert.deepEqual(ids, ['img-b', 'img-c', 'img-a', 'img-d']);
  });

  it('no-op when dragId === dragOverId', () => {
    const slots = computeGallerySlots(IMAGES, 'img-b', 'img-b');
    assert.deepEqual(slots.map((s) => s.id), ['img-a', 'img-b', 'img-c', 'img-d']);
    // The dragged item is still a placeholder
    assert.equal(slots.find((s) => s.id === 'img-b').kind, 'placeholder');
  });

  it('handles duplicate URLs with different IDs', () => {
    const dupes = [
      { id: 'img-1', url: 'http://x/same.jpg' },
      { id: 'img-2', url: 'http://x/same.jpg' },
      { id: 'img-3', url: 'http://x/other.jpg' },
    ];
    const slots = computeGallerySlots(dupes, 'img-1', 'img-3');
    // Each slot has a unique key
    const keys = slots.map((s) => s.key);
    assert.equal(new Set(keys).size, keys.length, 'all keys must be unique');
    // Only one placeholder
    assert.equal(slots.filter((s) => s.kind === 'placeholder').length, 1);
  });

  it('handles images without IDs (index fallback)', () => {
    const noIds = [
      { url: 'http://x/a.jpg' },
      { url: 'http://x/b.jpg' },
    ];
    const slots = computeGallerySlots(noIds, null, null);
    assert.equal(slots.length, 2);
    assert.ok(slots.every((s) => s.kind === 'tile'));
  });
});

describe('reorderImageIds', () => {
  const galleryId = (img) => img.id;

  it('moves an image forward', () => {
    const result = reorderImageIds(IMAGES, 'img-a', 'img-c', galleryId);
    assert.deepEqual(result, ['img-b', 'img-c', 'img-a', 'img-d']);
  });

  it('moves an image backward', () => {
    const result = reorderImageIds(IMAGES, 'img-d', 'img-b', galleryId);
    assert.deepEqual(result, ['img-a', 'img-d', 'img-b', 'img-c']);
  });

  it('returns null for same source and target', () => {
    assert.equal(reorderImageIds(IMAGES, 'img-b', 'img-b', galleryId), null);
  });

  it('returns null for missing IDs', () => {
    assert.equal(reorderImageIds(IMAGES, 'nope', 'img-b', galleryId), null);
  });

  it('returns null for null inputs', () => {
    assert.equal(reorderImageIds(IMAGES, null, 'img-b', galleryId), null);
    assert.equal(reorderImageIds(IMAGES, 'img-a', null, galleryId), null);
  });

  it('handles duplicate URLs keyed by different IDs', () => {
    const dupes = [
      { id: 'x1', url: 'http://x/same.jpg' },
      { id: 'x2', url: 'http://x/same.jpg' },
      { id: 'x3', url: 'http://x/other.jpg' },
    ];
    const result = reorderImageIds(dupes, 'x1', 'x3', (img) => img.id);
    assert.deepEqual(result, ['x2', 'x3', 'x1']);
  });

  it('order persists after simulated reload (idempotent)', () => {
    // Simulate: reorder, then rebuild images in that order
    const result1 = reorderImageIds(IMAGES, 'img-a', 'img-c', galleryId);
    assert.deepEqual(result1, ['img-b', 'img-c', 'img-a', 'img-d']);
    // Rebuild images in new order (simulating DB reload)
    const reloaded = result1.map((id) => IMAGES.find((im) => im.id === id));
    // Another reorder on the reloaded list [b, c, a, d] — move c to d
    const result2 = reorderImageIds(reloaded, 'img-c', 'img-d', galleryId);
    assert.deepEqual(result2, ['img-b', 'img-a', 'img-d', 'img-c']);
  });
});

describe('cancel / cleanup', () => {
  it('no placeholder when drag is cancelled (null dragId)', () => {
    // After cancel, dragId is null
    const slots = computeGallerySlots(IMAGES, null, null);
    assert.equal(slots.filter((s) => s.kind === 'placeholder').length, 0);
  });
});
