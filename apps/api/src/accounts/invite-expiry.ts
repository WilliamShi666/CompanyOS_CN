/**
 * Reads the member access end stored on a time-boxed invitation.
 *
 * `account_expires_at` lives in `bootstrap_grants` next to the project grants,
 * while `account_invitations.expires_at` is the separate invitation-link
 * expiry. Returns the first valid value as canonical ISO-8601, or null.
 */
export function inviteAccessExpiresAt(bootstrapGrants: unknown): string | null {
  if (!Array.isArray(bootstrapGrants)) return null;
  for (const raw of bootstrapGrants) {
    if (!raw || typeof raw !== 'object' || !('account_expires_at' in raw)) continue;
    const value = (raw as { account_expires_at?: unknown }).account_expires_at;
    if (typeof value !== 'string' || value.trim() === '') continue;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) continue;
    return date.toISOString();
  }
  return null;
}
