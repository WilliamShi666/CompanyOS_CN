/**
 * Who may decide an access request, for one HTTP request: the person holds
 * the right the granting route checks (`grantDecisionCheck`). A session never
 * decides. The Needs you list, GET /grant-requests and both decide routes use
 * this one rule.
 */
import type { Context } from 'hono';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { projectCapabilityAllowed } from './access';
import { folderGrantable, grantDecisionCheck, type GrantRequestRow } from './grant-requests';

/**
 * Whether the person calling may decide `row`: they hold the right the
 * granting route checks (`grantDecisionCheck`). A session never decides.
 * Memoized per action for a list.
 */
export function grantDeciderOf(c: Context, loaded: { userId: string; row: { accountId: string } }, projectId: string) {
  const byAction = new Map<string, Promise<boolean>>();
  const may = (action: string) => {
    let hit = byAction.get(action);
    if (!hit) {
      hit = projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, action).catch(() => false);
      byAction.set(action, hit);
    }
    return hit;
  };
  return async (row: Pick<GrantRequestRow, 'requesterType' | 'resourceType' | 'resourceId'>): Promise<boolean> => {
    if (isProjectSessionPrincipal(c)) return false;
    const check = grantDecisionCheck(row);
    if (check.kind === 'folder') return folderGrantable(check.driveId, check.path, credentialHeadersOf(c));
    for (const action of check.actions) if (!(await may(action))) return false;
    return true;
  };
}

/** The decider's own credential, for the granting route run in this process. */
export function credentialHeadersOf(c: Context): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['authorization', 'cookie', 'x-api-key']) {
    const value = c.req.header(name);
    if (value) headers[name] = value;
  }
  return headers;
}
