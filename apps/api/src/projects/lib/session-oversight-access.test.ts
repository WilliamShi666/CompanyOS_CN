/**
 * Hermetic unit + route contract test for the account session-oversight toggle
 * (`GET/PATCH /:workspaceId/iam/session-oversight`) and private-session read
 * access + audit trail (`loadVisibleSession`, `readsThroughOversightOnly`).
 *
 * Uses synthetic IDs only and exercises the real route handler + session
 * visibility engine against an in-memory backing store.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const MEMBER_ID = '55555555-5555-4555-8555-555555555555';
const PRIVATE_SESSION_ID = '66666666-6666-4666-8666-666666666666';

const state = {
  adminsSeeAllSessions: false,
  callerRoleByUser: new Map<string, 'owner' | 'admin' | 'member'>([
    [OWNER_ID, 'owner'],
    [ADMIN_ID, 'admin'],
    [MEMBER_ID, 'member'],
  ]),
  iamAudits: [] as Array<Record<string, unknown>>,
  auditEvents: [] as Array<Record<string, unknown>>,
  oversightInvalidations: 0,
};

const sessionRow = {
  sessionId: PRIVATE_SESSION_ID,
  accountId: ACCOUNT_ID,
  projectId: PROJECT_ID,
  branchName: `session/${PRIVATE_SESSION_ID}`,
  agentName: 'kortix',
  createdBy: MEMBER_ID,
  visibility: 'private',
  status: 'running',
  origin: 'user',
  initiatorType: 'user',
  spaceId: null,
  metadata: { name: 'Synthetic private session' },
};

const realIam = await import('../../iam');
mock.module('../../iam', () => ({
  ...realIam,
  assertAuthorized: async () => undefined,
}));

const realAuthorize = await import('../../iam/authorize');
mock.module('../../iam/authorize', () => ({
  ...realAuthorize,
  authorize: async () => ({ allowed: false, reason: 'denied' }),
}));

const realReadModels = await import('../../iam/read-models');
mock.module('../../iam/read-models', () => ({
  ...realReadModels,
  accountRoleFor: async (_accountId: string, userId: string) => state.callerRoleByUser.get(userId) ?? null,
}));

const realRows = await import('../../workspaces/rows');
mock.module('../../workspaces/rows', () => ({
  ...realRows,
  updateAccountRows: async (_where: unknown, set: { adminsSeeAllSessions?: boolean }) => {
    if (typeof set.adminsSeeAllSessions === 'boolean') {
      state.adminsSeeAllSessions = set.adminsSeeAllSessions;
    }
  },
}));

const realHttpHelpers = await import('../../accounts/iam/http-helpers');
mock.module('../../accounts/iam/http-helpers', () => ({
  ...realHttpHelpers,
  auditIam: async (_c: unknown, entry: Record<string, unknown>) => {
    state.iamAudits.push(entry);
  },
}));

const realAudit = await import('../../shared/audit');
mock.module('../../shared/audit', () => ({
  ...realAudit,
  recordAuditEvent: async (input: Record<string, unknown>) => {
    state.auditEvents.push(input);
  },
}));

const realShare = await import('../../connectors/share');
mock.module('../../connectors/share', () => ({
  ...realShare,
  resolveShareSubject: async (userId: string) => ({ userId, groupIds: [] }),
  loadSessionGrants: async () => new Map(),
}));

const realSpaceAccess = await import('../../shared/space-access');
mock.module('../../shared/space-access', () => ({
  ...realSpaceAccess,
  hiddenSpaceIds: async () => new Set<string>(),
}));

const realOversight = await import('../../iam/session-oversight');
mock.module('../../iam/session-oversight', () => ({
  ...realOversight,
  invalidateSessionOversight: () => {
    state.oversightInvalidations += 1;
  },
  hasAccountSessionOversight: async (userId: string, accountId: string) => {
    if (accountId !== ACCOUNT_ID) return false;
    const role = state.callerRoleByUser.get(userId);
    return realOversight.sessionOversightFrom({
      policyEnabled: state.adminsSeeAllSessions,
      callerIsAccountAdmin: role === 'owner' || role === 'admin',
    });
  },
}));

const { accountsView } = await import('../../workspaces/rows');
const { projectSessions } = await import('@kortix/db');
const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === accountsView) {
              return [{ enabled: state.adminsSeeAllSessions }];
            }
            if (table === projectSessions) {
              return [sessionRow];
            }
            return [];
          },
        }),
      }),
    }),
  },
}));

const { iamRouter } = await import('../../accounts/iam/app');
const { registerIamSessionOversightRoutes } = await import('../../accounts/iam/session-oversight');
const { loadVisibleSession, readsThroughOversightOnly } = await import('./session-visibility');

registerIamSessionOversightRoutes();

const testApp = new Hono();
testApp.use('*', async (c, next) => {
  const userId = c.req.header('x-test-user-id') ?? OWNER_ID;
  (c as unknown as { set: (k: string, v: unknown) => void }).set('userId', userId);
  await next();
});
testApp.route('/v1/accounts', iamRouter);

function loadedFor(userId: string) {
  return {
    userId,
    actor: null,
    row: {
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      metadata: {},
    } as never,
  };
}

beforeEach(() => {
  state.adminsSeeAllSessions = false;
  state.iamAudits = [];
  state.auditEvents = [];
  state.oversightInvalidations = 0;
});

describe('session oversight toggle -> private session read-only access + audit trail', () => {
  test('owner enables oversight via PATCH, opens member private session read-only with project/session audit metadata, then disables and loses access', async () => {
    // 1. Default OFF: GET reports enabled=false, can_change=true for owner and false for admin.
    const ownerGetBefore = await testApp.request(`/v1/accounts/${ACCOUNT_ID}/iam/session-oversight`, {
      headers: { 'x-test-user-id': OWNER_ID },
    });
    expect(ownerGetBefore.status).toBe(200);
    expect(await ownerGetBefore.json()).toEqual({ enabled: false, can_change: true });

    const adminGetBefore = await testApp.request(`/v1/accounts/${ACCOUNT_ID}/iam/session-oversight`, {
      headers: { 'x-test-user-id': ADMIN_ID },
    });
    expect(adminGetBefore.status).toBe(200);
    expect(await adminGetBefore.json()).toEqual({ enabled: false, can_change: false });

    // Non-owner admin cannot flip the policy.
    const adminPatch = await testApp.request(`/v1/accounts/${ACCOUNT_ID}/iam/session-oversight`, {
      method: 'PATCH',
      headers: { 'x-test-user-id': ADMIN_ID, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(adminPatch.status).toBe(403);
    expect((await adminPatch.json()) as { code: string }).toMatchObject({ code: 'account_owner_required' });

    // While OFF, Owner receives null (404) on member's private session even with oversight: true.
    expect(
      await loadVisibleSession(loadedFor(OWNER_ID), PRIVATE_SESSION_ID, null, null, { oversight: true }),
    ).toBeNull();

    // 2. Owner enables oversight via PATCH -> persists, invalidates cache, records IAM audit.
    const enableRes = await testApp.request(`/v1/accounts/${ACCOUNT_ID}/iam/session-oversight`, {
      method: 'PATCH',
      headers: { 'x-test-user-id': OWNER_ID, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({ enabled: true });
    expect(state.adminsSeeAllSessions).toBe(true);
    expect(state.oversightInvalidations).toBe(1);
    expect(state.iamAudits).toContainEqual(
      expect.objectContaining({
        accountId: ACCOUNT_ID,
        action: 'iam.session_oversight.enable',
        before: { admins_see_all_sessions: false },
        after: { admins_see_all_sessions: true },
      }),
    );

    // 3. Once enabled, Owner opens the member's private session read-only (200) and audit records projectId + sessionId.
    const visibleRead = await loadVisibleSession(loadedFor(OWNER_ID), PRIVATE_SESSION_ID, null, null, {
      oversight: true,
    });
    expect(visibleRead).not.toBeNull();
    expect(visibleRead!.isOwner).toBe(false);
    expect(visibleRead!.row.sessionId).toBe(PRIVATE_SESSION_ID);

    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({
        accountId: ACCOUNT_ID,
        projectId: PROJECT_ID,
        sessionId: PRIVATE_SESSION_ID,
        actorUserId: OWNER_ID,
        action: 'project.admin_oversight_session_read',
        resourceType: 'project_session',
        resourceId: PRIVATE_SESSION_ID,
      }),
    );

    // Write/prompt routes without `{ oversight: true }` stay closed and classify as `session_read_only`.
    expect(
      await loadVisibleSession(loadedFor(OWNER_ID), PRIVATE_SESSION_ID, null, null, {}),
    ).toBeNull();
    expect(await readsThroughOversightOnly(loadedFor(OWNER_ID), PRIVATE_SESSION_ID, null, null)).toBe(true);

    // 4. Owner disables oversight via PATCH -> Owner loses access (404) again immediately.
    const disableRes = await testApp.request(`/v1/accounts/${ACCOUNT_ID}/iam/session-oversight`, {
      method: 'PATCH',
      headers: { 'x-test-user-id': OWNER_ID, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toEqual({ enabled: false });
    expect(state.adminsSeeAllSessions).toBe(false);
    expect(state.oversightInvalidations).toBe(2);
    expect(state.iamAudits).toContainEqual(
      expect.objectContaining({
        accountId: ACCOUNT_ID,
        action: 'iam.session_oversight.disable',
        before: { admins_see_all_sessions: true },
        after: { admins_see_all_sessions: false },
      }),
    );

    expect(
      await loadVisibleSession(loadedFor(OWNER_ID), PRIVATE_SESSION_ID, null, null, { oversight: true }),
    ).toBeNull();
  });
});
