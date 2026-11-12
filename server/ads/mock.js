// Mock mode: build and test without any keys. Never active in production.
export function adsMockEnabled() {
  if (process.env.NODE_ENV === 'production') return false;
  if ((process.env.ADS_MOCK || '').trim() === '1') return true;
  return !(process.env.COMPOSIO_API_KEY || '').trim();
}
