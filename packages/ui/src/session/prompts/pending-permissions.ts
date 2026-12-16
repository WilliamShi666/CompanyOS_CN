import type { PermissionRequest } from '../../internal/session-types/types';

/**
 * A stored permission ask as the asks list returns it (the fields this merge
 * reads). Parked asks outlive the live call: the runtime no longer waits on
 * them, so the session renders them beside live permissions until decided.
 */
export interface ParkedPermissionAsk {
  kind: string;
  request_id: string;
  permission?: {
    permission: string;
    patterns: string[];
    args?: unknown;
  } | null;
}

/**
 * Build the session's permission cards: the live runtime permissions plus any
 * parked permission asks that are not already live.
 *
 * A request the person already answered live is in `resolvedPermissionIds`
 * (the pending store records it before the reply returns). The stored asks
 * list can still carry that same request for up to its next 30 s poll — and
 * external harnesses do not publish a runtime `permission.replied` frame that
 * would refetch it sooner. Without the resolved filter the answered call
 * reappears as its parked copy the moment the live card leaves.
 */
export function mergePendingPermissions(input: {
  livePermissions: readonly PermissionRequest[];
  parkedAsks: readonly ParkedPermissionAsk[];
  resolvedPermissionIds: readonly string[];
  sessionId: string;
}): PermissionRequest[] {
  const live = new Set(input.livePermissions.map((p) => p.id));
  const resolved = new Set(input.resolvedPermissionIds);
  const parked = input.parkedAsks
    .filter(
      (ask) =>
        ask.kind === 'permission' &&
        ask.permission &&
        !live.has(ask.request_id) &&
        !resolved.has(ask.request_id),
    )
    .map(
      (ask): PermissionRequest => ({
        id: ask.request_id,
        sessionID: input.sessionId,
        permission: ask.permission!.permission,
        patterns: ask.permission!.patterns,
        metadata:
          ask.permission!.args && typeof ask.permission!.args === 'object'
            ? (ask.permission!.args as Record<string, unknown>)
            : {},
        always: ['*'],
      }),
    );
  return parked.length ? [...input.livePermissions, ...parked] : [...input.livePermissions];
}
