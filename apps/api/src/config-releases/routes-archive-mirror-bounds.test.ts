/**
 * Characterization pin for `GET /v1/projects/:projectId/config-archives/:configTreeId`.
 *
 * A config archive that misses the store falls back to the git mirror. Both
 * mirror callbacks must stay bounded to one short fetch so a slow upstream
 * cannot hold the request past the API's 25 s processing deadline, and the
 * route must opt into stale mirror reads so a warm mirror answers when the
 * bounded fetch fails.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';

const accountId = '10000000-0000-4000-8000-000000000000';
const projectId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const treeId = 'a'.repeat(40);

let staleReadCalls = 0;
const refreshCalls: Array<{ force: unknown; opts: unknown }> = [];
let mirrorCallback: (() => Promise<string>) | null = null;
let forcedCallback: (() => Promise<string>) | null = null;

const app = new OpenAPIHono<any>();
app.use('*', async (c, next) => {
  c.set('authType', 'supabase');
  c.set('sessionId', 'browser-login');
  await next();
});

mock.module('../projects/lib/app', () => ({ projectsApp: app }));

const realAccess = await import('../projects/lib/access');
mock.module('../projects/lib/access', () => ({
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

const realMirror = await import('../projects/git/mirror');
mock.module('../projects/git/mirror', () => ({
  ...realMirror,
  allowStaleMirrorReads: () => {
    staleReadCalls += 1;
  },
  refFetchTimeoutMs: () => 5000,
  refreshMirror: async (_project: unknown, force?: unknown, opts?: unknown) => {
    refreshCalls.push({ force, opts });
    return '/tmp/kortix-test-mirror.git';
  },
}));

const realServeArchive = await import('./serve-archive');
mock.module('./serve-archive', () => ({
  ...realServeArchive,
  serveConfigArchive: async (
    _project: unknown,
    _treeId: string,
    mirror: () => Promise<string>,
    forcedMirror: () => Promise<string>,
  ) => {
    mirrorCallback = mirror;
    forcedCallback = forcedMirror;
    return new Response('archive', { status: 200 });
  },
}));

(await import('./routes')).registerConfigReleaseRoutes();

beforeEach(() => {
  staleReadCalls = 0;
  refreshCalls.length = 0;
  mirrorCallback = null;
  forcedCallback = null;
});

describe('GET /config-archives — bounded mirror fallback', () => {
  test('opts into stale mirror reads and bounds both refreshes to one attempt', async () => {
    const response = await app.request(`/${projectId}/config-archives/${treeId}`);
    expect(response.status).toBe(200);
    expect(staleReadCalls).toBe(1);
    expect(mirrorCallback).not.toBeNull();
    expect(forcedCallback).not.toBeNull();

    await mirrorCallback!();
    await forcedCallback!();

    expect(refreshCalls).toEqual([
      {
        force: false,
        opts: { fullFetchTimeoutMs: 5000, fullFetchMaxAttempts: 1, skipEnsureTrees: true },
      },
      {
        force: true,
        opts: { fullFetchTimeoutMs: 5000, fullFetchMaxAttempts: 1, skipEnsureTrees: true },
      },
    ]);
  });
});
