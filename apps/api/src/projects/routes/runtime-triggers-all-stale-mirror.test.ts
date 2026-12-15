/**
 * Characterization pin for `GET /v1/workspaces/:id/triggers/all`.
 *
 * The route reads the project manifest. Its sibling `GET /triggers` opts into
 * stale mirror reads so a slow or unreachable upstream cannot hold the page
 * past the request deadline. This pin keeps `/triggers/all` on the same
 * bounded path.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';

const accountId = '10000000-0000-4000-8000-000000000000';
const projectId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';

let staleReadCalls = 0;
let loadCalls = 0;

const app = new OpenAPIHono<any>();
app.use('*', async (c, next) => {
  c.set('authType', 'supabase');
  c.set('sessionId', 'browser-login');
  await next();
});

mock.module('../lib/app', () => ({ projectsApp: app }));

const realMirror = await import('../git/mirror');
mock.module('../git/mirror', () => ({
  ...realMirror,
  allowStaleMirrorReads: () => {
    staleReadCalls++;
  },
}));

const realAccess = await import('../lib/access');
mock.module('../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async () => ({
    userId,
    row: {
      accountId,
      projectId,
      metadata: {},
      repoUrl: 'https://example.test/repo',
      defaultBranch: 'main',
      manifestPath: 'kortix.yaml',
    },
  }),
  assertProjectCapability: async () => {},
}));

const realTriggerDraft = await import('../lib/trigger-draft');
mock.module('../lib/trigger-draft', () => ({
  ...realTriggerDraft,
  loadTriggersForResponse: async () => {
    loadCalls++;
    return { triggers: [], triggers_paused: false, account_automations_paused: false, errors: [] };
  },
}));

const realRuntimeTriggers = await import('../lib/runtime-triggers');
mock.module('../lib/runtime-triggers', () => ({
  ...realRuntimeTriggers,
  listRuntimeAgentTriggers: async () => [],
}));

const realSessionReminders = await import('./session-reminders');
mock.module('./session-reminders', () => ({
  ...realSessionReminders,
  listVisibleProjectReminders: async () => ({ rows: [], names: new Map() }),
}));

(await import('./runtime-triggers')).registerRuntimeTriggersRoutes();

beforeEach(() => {
  staleReadCalls = 0;
  loadCalls = 0;
});

describe('GET /triggers/all — page-view git reads', () => {
  test('opts into stale mirror reads before loading the manifest', async () => {
    const response = await app.request(`/${projectId}/triggers/all`);
    expect(response.status).toBe(200);
    expect(loadCalls).toBe(1);
    expect(staleReadCalls).toBe(1);
  });
});
