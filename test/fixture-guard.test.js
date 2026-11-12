import assert from 'node:assert/strict';
import test from 'node:test';
import { screenshotFixturesAllowed } from '../scripts/fixtureGuard.js';

test('screenshot fixtures stay out of production and out of an unmarked process', () => {
  assert.equal(screenshotFixturesAllowed({ NODE_ENV: 'production', SCREENSHOT_FIXTURES: '1' }, ['--seed', '--fixtures']), false);
  assert.equal(screenshotFixturesAllowed({ NODE_ENV: 'production' }, ['--seed']), false);
  assert.equal(screenshotFixturesAllowed({ NODE_ENV: 'development' }, ['--seed']), false);
  assert.equal(screenshotFixturesAllowed({ SCREENSHOT_FIXTURES: '1' }, ['--seed']), true);
  assert.equal(screenshotFixturesAllowed({}, ['node', 'scripts/screenshots.mjs', '--fixtures']), true);
});
