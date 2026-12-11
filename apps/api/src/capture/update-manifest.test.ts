import { afterEach, describe, expect, spyOn, test } from 'bun:test';

const ORIGINAL_ENV = {
  ALLOWED_SANDBOX_PROVIDERS: process.env.ALLOWED_SANDBOX_PROVIDERS,
  FRONTEND_URL: process.env.FRONTEND_URL,
  INTERNAL_KORTIX_ENV: process.env.INTERNAL_KORTIX_ENV,
  SUPABASE_URL: process.env.SUPABASE_URL,
};
process.env.ALLOWED_SANDBOX_PROVIDERS = 'platinum';
process.env.FRONTEND_URL = 'https://app.test.kortix.local';
process.env.INTERNAL_KORTIX_ENV = 'dev';
process.env.SUPABASE_URL = 'https://supabase.test.kortix.local';

const { logger } = await import('../lib/logger');
const {
  CAPTURE_MANIFEST_TIMEOUT_MS,
  latestCaptureVersion,
  resetCaptureManifestCacheForTests,
} = await import('./update-manifest');

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetCaptureManifestCacheForTests();
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('capture update manifest resilience (BUG-09)', () => {
  test('uses a WAN-tolerant default timeout (>= 15s) instead of 5s', () => {
    expect(CAPTURE_MANIFEST_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
  });

  test('caches last known version and throttles repeated unavailability warnings', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
      }) as unknown as typeof fetch;

      expect(await latestCaptureVersion(10_000)).toBeNull();
      // Within 1h TTL: returns cached null without hitting network again.
      expect(await latestCaptureVersion(20_000)).toBeNull();
      expect(calls).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
