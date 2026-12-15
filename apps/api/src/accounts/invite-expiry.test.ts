import { describe, expect, test } from 'bun:test';
import { AccountInviteSchema } from './core/app';
import { serializeAccountInvite } from './core/invites';
import { inviteAccessExpiresAt } from './invite-expiry';

const ACCESS_ENDS = '2026-12-24T15:59:59.999Z';
const INVITE_ENDS = '2026-12-29T20:11:05.335Z';

describe('inviteAccessExpiresAt', () => {
  test('reads the first valid account expiry from bootstrap grants', () => {
    expect(
      inviteAccessExpiresAt([
        { group_id: '00000000-0000-4000-8000-000000000010' },
        { project_id: '00000000-0000-4000-8000-000000000011', role: 'member' },
        { account_expires_at: 'not-a-date' },
        { account_expires_at: ACCESS_ENDS },
        { account_expires_at: '2026-12-25T15:59:59.999Z' },
      ]),
    ).toBe(ACCESS_ENDS);
  });

  test('returns null when no valid account expiry is present', () => {
    for (const grants of [
      null,
      undefined,
      [],
      {},
      [{ account_expires_at: null }],
      [{ account_expires_at: 123 }],
      [{ account_expires_at: 'not-a-date' }],
    ]) {
      expect(inviteAccessExpiresAt(grants)).toBeNull();
    }
  });
});

describe('serializeAccountInvite', () => {
  const row = {
    inviteId: '00000000-0000-4000-8000-000000000020',
    email: 'invitee@example.test',
    initialRole: 'member',
    invitedBy: '00000000-0000-4000-8000-000000000021',
    createdAt: new Date('2026-12-15T20:11:05.336Z'),
    expiresAt: new Date(INVITE_ENDS),
    bootstrapGrants: [{ account_expires_at: ACCESS_ENDS }],
  };

  test('keeps the invite-link expiry and adds the chosen access end separately', () => {
    const out = serializeAccountInvite(row);
    expect(out.expires_at).toBe(INVITE_ENDS);
    expect(out.access_expires_at).toBe(ACCESS_ENDS);
    expect(AccountInviteSchema.parse(out)).toMatchObject({
      expires_at: INVITE_ENDS,
      access_expires_at: ACCESS_ENDS,
    });
  });

  test('reports null when the invite has no access end', () => {
    const out = serializeAccountInvite({ ...row, bootstrapGrants: [] });
    expect(out.access_expires_at).toBeNull();
  });
});
