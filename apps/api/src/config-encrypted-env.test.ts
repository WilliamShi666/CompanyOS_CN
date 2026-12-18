import { describe, expect, test } from 'bun:test';
import { buildDotenvxWarning, sanitizeEncryptedEnv } from './shared/config-encrypted-env';

const SCHEMA_KEYS = new Set([
  'DATABASE_URL',
  'API_KEY_SECRET',
  'PLATINUM_API_KEY',
  'TELNYX_API_KEY',
  'STRIPE_SECRET_KEY',
]);

describe('sanitizeEncryptedEnv & buildDotenvxWarning (BUG-09)', () => {
  test('ignores non-API keys (NEXT_PUBLIC_*) and strips undecrypted optional API secrets so they never leak as live keys', () => {
    const rawEnv: Record<string, string | undefined> = {
      DATABASE_URL: 'postgres://local/db',
      API_KEY_SECRET: 'synthetic-secret-value-at-least-32-chars',
      PLATINUM_API_KEY: 'pt_live_synthetic',
      TELNYX_API_KEY: 'encrypted:BGsyntheticTelnyxCiphertext',
      STRIPE_SECRET_KEY: 'encrypted:BGsyntheticStripeCiphertext',
      NEXT_PUBLIC_APP_URL: 'encrypted:BGsyntheticWebUrl',
      NEXT_PUBLIC_BILLING_ENABLED: 'encrypted:BGsyntheticWebFlag',
      NEXT_PUBLIC_KORTIX_PERSONAL_CONTACT: 'encrypted:BGsyntheticContact',
    };

    const { sanitized, encryptedSchemaKeys } = sanitizeEncryptedEnv(rawEnv, SCHEMA_KEYS, false);

    // Optional encrypted API keys are omitted so Zod defaults them to '' instead of literal "encrypted:..."
    expect(sanitized.TELNYX_API_KEY).toBeUndefined();
    expect(sanitized.STRIPE_SECRET_KEY).toBeUndefined();
    // Plaintext overridden keys remain intact
    expect(sanitized.DATABASE_URL).toBe('postgres://local/db');
    expect(sanitized.PLATINUM_API_KEY).toBe('pt_live_synthetic');
    // Non-API keys (NEXT_PUBLIC_*) are excluded from encryptedSchemaKeys
    expect(encryptedSchemaKeys).toEqual(['STRIPE_SECRET_KEY', 'TELNYX_API_KEY']);

    // Self-hosted mode (billingOn=false) with no missing required/conditional vars: ZERO spurious warning
    expect(buildDotenvxWarning(encryptedSchemaKeys, new Set(), false)).toBeNull();
  });

  test('still warns in self-hosted mode when a required or conditionally required API secret remains encrypted', () => {
    const rawEnv: Record<string, string | undefined> = {
      DATABASE_URL: 'encrypted:BGsyntheticDbUrl',
      PLATINUM_API_KEY: 'encrypted:BGsyntheticPlatinumKey',
      TELNYX_API_KEY: 'encrypted:BGsyntheticTelnyxKey',
      NEXT_PUBLIC_APP_URL: 'encrypted:BGsyntheticWebUrl',
    };

    const { sanitized, encryptedSchemaKeys } = sanitizeEncryptedEnv(rawEnv, SCHEMA_KEYS, false);
    expect(sanitized.DATABASE_URL).toBeUndefined();
    expect(sanitized.PLATINUM_API_KEY).toBeUndefined();

    const warning = buildDotenvxWarning(
      encryptedSchemaKeys,
      new Set(['DATABASE_URL', 'PLATINUM_API_KEY']),
      false,
    );
    expect(warning).not.toBeNull();
    expect(warning!.var).toBe('dotenvx');
    expect(warning!.level).toBe('warn');
    expect(warning!.message).toContain('2 value(s) are still encrypted (DATABASE_URL, PLATINUM_API_KEY)');
    expect(warning!.message).not.toContain('NEXT_PUBLIC_APP_URL');
    expect(warning!.message).not.toContain('TELNYX_API_KEY');
  });

  test('warns for all encrypted API schema keys in managed/cloud mode (billingOn=true), excluding NEXT_PUBLIC_*, while keeping raw placeholders intact', () => {
    const rawEnv: Record<string, string | undefined> = {
      STRIPE_SECRET_KEY: 'encrypted:BGsyntheticStripeKey',
      TELNYX_API_KEY: 'encrypted:BGsyntheticTelnyxKey',
      NEXT_PUBLIC_APP_URL: 'encrypted:BGsyntheticWebUrl',
    };
    const { sanitized, encryptedSchemaKeys } = sanitizeEncryptedEnv(rawEnv, SCHEMA_KEYS, true);
    expect(sanitized.STRIPE_SECRET_KEY).toBe('encrypted:BGsyntheticStripeKey');
    expect(encryptedSchemaKeys).toEqual(['STRIPE_SECRET_KEY', 'TELNYX_API_KEY']);

    const warning = buildDotenvxWarning(encryptedSchemaKeys, new Set(), true);
    expect(warning).not.toBeNull();
    expect(warning!.message).toContain('2 value(s) are still encrypted (STRIPE_SECRET_KEY, TELNYX_API_KEY)');
  });
});
