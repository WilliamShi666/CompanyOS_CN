import { describe, expect, test } from 'bun:test';
import { formatDate } from '@kortix/ui/access/access/index';
import { pendingInviteExpiryLines } from './pending-invite-expiry';

const INVITE_ENDS = '2026-12-29T20:11:05.335Z';
const ACCESS_ENDS = '2026-12-24T15:59:59.999Z';
const LABELS = { accessEnds: '访问结束', inviteExpires: '邀请过期时间' };

describe('pending invite expiry lines', () => {
  test('shows the chosen access end before the invite-link expiry', () => {
    expect(
      pendingInviteExpiryLines(
        { expires_at: INVITE_ENDS, access_expires_at: ACCESS_ENDS },
        LABELS,
      ),
    ).toEqual([
      `访问结束 ${formatDate(ACCESS_ENDS)}`,
      `邀请过期时间 ${formatDate(INVITE_ENDS)}`,
    ]);
  });

  test('keeps the invite-link expiry for open-ended and older API responses', () => {
    for (const invite of [
      { expires_at: INVITE_ENDS, access_expires_at: null },
      { expires_at: INVITE_ENDS },
    ]) {
      expect(pendingInviteExpiryLines(invite, LABELS)).toEqual([
        `邀请过期时间 ${formatDate(INVITE_ENDS)}`,
      ]);
    }
  });
});
