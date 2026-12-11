export interface DotenvxEnvIssue {
  var: string;
  message: string;
  level: 'error' | 'warn';
}

/**
 * Inspects undecrypted dotenvx (`encrypted:...`) values in `rawEnv`:
 * - Only keys declared in `schemaKeys` (API env vars) are tracked; non-API keys
 *   such as `NEXT_PUBLIC_*` are ignored by `kortix-api`.
 * - In self-hosted mode (`billingOn === false`), undecrypted API keys are
 *   omitted from `sanitized` so optional credentials (e.g. `TELNYX_API_KEY`,
 *   `STRIPE_SECRET_KEY`) default to empty instead of leaking literal
 *   `"encrypted:..."` strings to downstream clients, while still failing
 *   validation if a required/conditional key was not overridden in plaintext.
 * - In managed/cloud mode (`billingOn === true`), `sanitized` preserves `rawEnv`
 *   so static tooling (e.g. OpenAPI/catalog dumps in CI without dotenvx keys)
 *   keeps working, while `buildDotenvxWarning` still flags encrypted API keys.
 */
export function sanitizeEncryptedEnv(
  rawEnv: Record<string, string | undefined>,
  schemaKeys: ReadonlySet<string>,
  billingOn: boolean,
): {
  sanitized: Record<string, string | undefined>;
  encryptedSchemaKeys: string[];
} {
  const sanitized: Record<string, string | undefined> = { ...rawEnv };
  const encryptedSchemaKeys: string[] = [];

  for (const name of Object.keys(rawEnv)) {
    const value = rawEnv[name];
    if (!value?.startsWith('encrypted:')) continue;
    if (!schemaKeys.has(name)) continue;
    encryptedSchemaKeys.push(name);
    if (!billingOn) delete sanitized[name];
  }

  encryptedSchemaKeys.sort();
  return { sanitized, encryptedSchemaKeys };
}

/**
 * Builds the `dotenvx` startup warning when undecrypted API env vars actually
 * matter:
 * - In managed/cloud mode (`billingOn === true`), every undecrypted API key is
 *   reported so developers know to unlock dotenvx.
 * - In self-hosted mode (`billingOn === false`), operators override only the
 *   vars they use and do not hold Kortix's private dotenvx key: report only
 *   undecrypted keys that caused a schema error or conditional missing-key
 *   issue, and emit nothing when all required/active vars are already provided
 *   in plaintext.
 */
export function buildDotenvxWarning(
  encryptedSchemaKeys: readonly string[],
  issueVars: ReadonlySet<string>,
  billingOn: boolean,
): DotenvxEnvIssue | null {
  const relevant = billingOn
    ? encryptedSchemaKeys
    : encryptedSchemaKeys.filter((name) => issueVars.has(name));

  if (relevant.length === 0) return null;

  const shown = relevant.slice(0, 3).join(', ');
  const more = relevant.length > 3 ? ` and ${relevant.length - 3} more` : '';
  return {
    var: 'dotenvx',
    message:
      `${relevant.length} value(s) are still encrypted (${shown}${more}): no dotenvx private key was found. ` +
      'Run `dotenvx armor login` (dotenvx 2.7.1 or newer), or set DOTENV_PRIVATE_KEY, or restore apps/api/.env.keys.',
    level: 'warn',
  };
}
