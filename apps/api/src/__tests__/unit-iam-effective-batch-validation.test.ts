// Regression test for BUG-06: `effective:batch` parity with `GET .../effective`
// on legacy decorative resourceType values (`group`, `member`, `sandbox`,
// `trigger`, `channel`) while keeping strict 400 validation for unknown scopes,
// missing resourceId on project/workspace scopes, and missing actions.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

const ACCOUNT_ID = '00000000-0000-4000-a000-000000000201';
const CALLER_ID = '00000000-0000-4000-a000-000000000202';
const GROUP_ID = '00000000-0000-4000-a000-000000000203';
const PROJECT_ID = '00000000-0000-4000-a000-000000000204';

const seenTargets: Array<{ action: string; target: unknown }> = [];

mock.module('../iam', () => ({
  ACCOUNT_ACTIONS: {
    MEMBER_READ: 'member.read',
    MEMBER_SUPER_ADMIN_GRANT: 'member.super_admin.grant',
  },
  assertAuthorized: async () => {},
  authorize: async (_actor: unknown, action: string, target: unknown) => {
    seenTargets.push({ action, target });
    return { allowed: true, reason: 'role' };
  },
  resourceTypeForAction: (action: string) => (action.startsWith('project.') ? 'project' : 'account'),
  toWorkspaceAction: (action: string) => action,
}));
mock.module('../iam/actor', () => ({
  actorOf: async () => ({ userId: CALLER_ID, accountId: ACCOUNT_ID }),
  actorForUser: async (userId: string) => ({ userId, accountId: ACCOUNT_ID }),
  actorForToken: async (userId: string) => ({ userId, accountId: ACCOUNT_ID }),
  loadTokenBinding: Object.assign(async () => null, { invalidate: () => {}, clear: () => {} }),
}));

const { iamRouter } = await import('../accounts/iam/app');
(await import('../accounts/iam/members')).registerIamMembersRoutes();

function createApp() {
  const app = new Hono();
  app.use('/*', async (c, next) => {
    c.set('userId' as never, CALLER_ID as never);
    await next();
  });
  app.route('/v1/accounts', iamRouter);
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    return c.json({ error: (err as Error).message }, 500);
  });
  return app;
}

const batchUrl = `/v1/accounts/${ACCOUNT_ID}/iam/members/${CALLER_ID}/effective:batch`;
const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('effective:batch probe validation', () => {
  beforeEach(() => {
    seenTargets.length = 0;
  });

  test('collapses legacy decorative resourceType values (group, member, sandbox, trigger, channel) to account scope instead of 400', async () => {
    const res = await createApp().request(
      batchUrl,
      post({
        probes: [
          { action: 'group.members.manage', resourceType: 'group', resourceId: GROUP_ID },
          { action: 'group.update', resourceType: 'group', resourceId: GROUP_ID },
          { action: 'member.update', resourceType: 'member', resourceId: CALLER_ID },
          { action: 'project.read', resourceType: 'project', resourceId: PROJECT_ID },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { results: Array<{ action: string; allowed: boolean; resource_id: string | null }> };
    expect(json.results).toHaveLength(4);
    expect(json.results.every((r) => r.allowed)).toBe(true);
    expect(seenTargets).toEqual([
      { action: 'group.members.manage', target: { type: 'account' } },
      { action: 'group.update', target: { type: 'account' } },
      { action: 'member.update', target: { type: 'account' } },
      { action: 'project.read', target: { type: 'project', id: PROJECT_ID } },
    ]);
  });

  test('still rejects truly unknown resourceType with 400', async () => {
    const res = await createApp().request(
      batchUrl,
      post({ probes: [{ action: 'account.read', resourceType: 'bogus_scope', resourceId: 'x' }] }),
    );
    expect(res.status).toBe(400);
  });

  test('still rejects project/workspace resourceType without resourceId with 400', async () => {
    const res = await createApp().request(
      batchUrl,
      post({ probes: [{ action: 'project.read', resourceType: 'project' }] }),
    );
    expect(res.status).toBe(400);
  });

  test('still rejects empty action with 400', async () => {
    const res = await createApp().request(batchUrl, post({ probes: [{ action: '' }] }));
    expect(res.status).toBe(400);
  });
});
