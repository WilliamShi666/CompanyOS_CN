import type { AccountInvitation } from '@kortix/sdk';
import { formatDate } from '@kortix/ui/access/access/index';

export interface PendingInviteExpiryLabels {
  accessEnds: string;
  inviteExpires: string;
}

/**
 * Tooltip lines for a pending invite. The chosen member access end comes
 * first when set; the separate invitation-link expiry stays visible.
 */
export function pendingInviteExpiryLines(
  invite: Pick<AccountInvitation, 'expires_at' | 'access_expires_at'>,
  labels: PendingInviteExpiryLabels,
): string[] {
  const lines: string[] = [];
  if (invite.access_expires_at) {
    lines.push(`${labels.accessEnds} ${formatDate(invite.access_expires_at)}`);
  }
  lines.push(`${labels.inviteExpires} ${formatDate(invite.expires_at)}`);
  return lines;
}
