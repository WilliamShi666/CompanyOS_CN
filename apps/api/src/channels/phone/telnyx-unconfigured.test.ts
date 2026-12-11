import { afterEach, describe, expect, test } from 'bun:test';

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

const { config } = await import('../../config');
const { ensureManagedTelnyxAccount, isUsableTelnyxApiKey, managedTelnyxAccount } = await import('./telnyx-api');

const originalFetch = globalThis.fetch;
const originalTelnyxKey = config.TELNYX_API_KEY;

afterEach(() => {
  globalThis.fetch = originalFetch;
  (config as { TELNYX_API_KEY: string }).TELNYX_API_KEY = originalTelnyxKey;
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('Telnyx unconfigured / undecrypted key skip (BUG-09)', () => {
  test('isUsableTelnyxApiKey rejects empty, whitespace, and undecrypted dotenvx values', () => {
    expect(isUsableTelnyxApiKey(undefined)).toBe(false);
    expect(isUsableTelnyxApiKey('')).toBe(false);
    expect(isUsableTelnyxApiKey('   ')).toBe(false);
    expect(isUsableTelnyxApiKey('encrypted:BGsyntheticCiphertext')).toBe(false);
    expect(isUsableTelnyxApiKey('KEY_synthetic_usable')).toBe(true);
  });

  test('ensureManagedTelnyxAccount and managedTelnyxAccount skip without network call when key is empty or encrypted', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('Telnyx API should not be called when unconfigured');
    }) as unknown as typeof fetch;

    for (const key of ['', '   ', 'encrypted:BGsyntheticCiphertext']) {
      (config as { TELNYX_API_KEY: string }).TELNYX_API_KEY = key;
      expect(managedTelnyxAccount()).toBeNull();
      expect(await ensureManagedTelnyxAccount('https://api.test.kortix.local')).toEqual([]);
    }
    expect(fetchCalls).toBe(0);
  });
});
