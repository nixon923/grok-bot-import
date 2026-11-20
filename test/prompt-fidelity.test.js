/**
 * Prompt fidelity tests (§12.1).
 * Assert that the 4 pipeline prompt constants are byte-identical to the original.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
  LISTING_ALL_IN_ONE_USER_PROMPT,
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT,
  SEO_TITLE_SIMPLE_USER_PROMPT,
} from '../server/pipelinePrompts.js';

import { EXPECTED_HASHES, EXPECTED_LENGTHS } from './fixtures/original-prompts/pipeline-prompts.original.js';

function sha256(str) {
  return createHash('sha256').update(str).digest('hex');
}

function firstDiff(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return i;
  }
  return a.length !== b.length ? len : -1;
}

describe('§12.1 prompt fidelity', () => {
  const prompts = {
    LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
    LISTING_ALL_IN_ONE_USER_PROMPT,
    SEO_TITLE_SIMPLE_SYSTEM_PROMPT,
    SEO_TITLE_SIMPLE_USER_PROMPT,
  };

  for (const [name, value] of Object.entries(prompts)) {
    test(`${name} length matches original`, () => {
      assert.equal(value.length, EXPECTED_LENGTHS[name], `${name} length mismatch: ${value.length} vs expected ${EXPECTED_LENGTHS[name]}`);
    });

    test(`${name} sha256 matches original`, () => {
      const hash = sha256(value);
      if (hash !== EXPECTED_HASHES[name]) {
        // Find first diff to help debugging
        assert.fail(`${name} sha256 mismatch.\n  Got:      ${hash}\n  Expected: ${EXPECTED_HASHES[name]}\n  Length: ${value.length} vs ${EXPECTED_LENGTHS[name]}`);
      }
    });
  }
});

describe('§12.1 size chart prompt fidelity', () => {
  test('GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT is non-empty', async () => {
    const { GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT } = await import('../server/importv2/sizeChart.js');
    assert.ok(GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT.length > 100, 'Size chart prompt should be substantial');
    assert.ok(GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT.includes('{{ADDITIONAL_INSTRUCTIONS}}'), 'Should have placeholder');
  });

  test('SIZE_CHART_SHIFT_DOWN instructions exist', async () => {
    const mod = await import('../server/importv2/sizeChart.js');
    assert.ok(mod.SIZE_CHART_SHIFT_DOWN1_INSTRUCTION?.length > 10);
    assert.ok(mod.SIZE_CHART_SHIFT_DOWN2_INSTRUCTION?.length > 10);
  });
});
