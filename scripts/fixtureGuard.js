// Screenshot rows are written only by scripts/screenshots.mjs --seed.
// The server never calls this. Production and an unmarked process both refuse.
export function screenshotFixturesAllowed(env = process.env, argv = process.argv) {
  if (env.NODE_ENV === 'production') return false;
  const flagged = env.SCREENSHOT_FIXTURES === '1' || argv.includes('--fixtures');
  return flagged;
}
