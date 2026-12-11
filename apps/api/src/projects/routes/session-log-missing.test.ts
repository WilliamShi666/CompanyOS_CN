import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

const ORIGINAL_ENV = {
  ALLOWED_SANDBOX_PROVIDERS: process.env.ALLOWED_SANDBOX_PROVIDERS,
  FRONTEND_URL: process.env.FRONTEND_URL,
  INTERNAL_KORTIX_ENV: process.env.INTERNAL_KORTIX_ENV,
  SUPABASE_URL: process.env.SUPABASE_URL,
};
process.env.ALLOWED_SANDBOX_PROVIDERS = 'platinum';
process.env.FRONTEND_URL = 'https://app.test.kortix.local';
process.env.INTERNAL_KORTIX_ENV = 'dev';
process.env.SUPABASE_URL = 'https://supabase.test.kortix.local';

const PROJECT_ID = 'e1100000-0000-4000-a000-000000000001';
const VALID_SESSION_ID = 'e1200000-0000-4000-a000-000000000001';
const MISSING_SESSION_ID = 'e1200000-0000-4000-a000-000000000099';
const TOMBSTONED_SESSION_ID = 'e1200000-0000-4000-a000-000000000088';

let storedPageResult: unknown = null;

mock.module('./lib/route-bindings', () => ({
  resolveSessionBinding: async () => ({
    kind: 'ok',
    loaded: { userId: 'e1300000-0000-4000-a000-000000000001', row: { accountId: 'e1400000-0000-4000-a000-000000000001', metadata: {} } },
  }),
}));

const realAccess = await import('../lib/access');
mock.module('../lib/access', () => ({
  ...realAccess,
  assertProjectCapability: async () => {},
  agentSessionReadRefusal: async () => null,
  loadVisibleSession: async (_loaded: unknown, sessionId: string) => {
    if (sessionId === MISSING_SESSION_ID) return null;
    if (sessionId === TOMBSTONED_SESSION_ID) return { row: { deletedAt: new Date() } };
    return { row: { deletedAt: null } };
  },
  sessionIsTombstoned: (row: { deletedAt?: Date | null }) => Boolean(row.deletedAt),
}));

const realSessionLogRead = await import('../session-log-read');
mock.module('../session-log-read', () => ({
  ...realSessionLogRead,
  readSessionLogPage: async () => storedPageResult as never,
}));

const { projectsApp } = await import('../lib/app');
const { registerSessionLogRoutes } = await import('./session-log');
registerSessionLogRoutes();

beforeEach(() => {
  storedPageResult = null;
});

afterAll(() => {
  mock.restore();
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('GET …/sessions/:id/log missing_ok contract (BUG-08)', () => {
  test('valid session without a stored log yet answers 200 missing marker when missing_ok=1, and keeps 404 by default (CLI contract)', async () => {
    storedPageResult = null;

    const webPoll = await projectsApp.request(`/${PROJECT_ID}/sessions/${VALID_SESSION_ID}/log?limit=40&missing_ok=1`);
    expect(webPoll.status).toBe(200);
    expect(await webPoll.json()).toEqual({ missing: true, code: 'session_log_missing' });

    const cliRead = await projectsApp.request(`/${PROJECT_ID}/sessions/${VALID_SESSION_ID}/log?limit=10`);
    expect(cliRead.status).toBe(404);
    expect(await cliRead.json()).toEqual({ error: 'No session log for this session', code: 'session_log_missing' });
  });

  test('nonexistent, unauthorized, or tombstoned sessions still return genuine 404 even with missing_ok=1', async () => {
    const missing = await projectsApp.request(`/${PROJECT_ID}/sessions/${MISSING_SESSION_ID}/log?limit=40&missing_ok=1`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Not found' });

    const tombstoned = await projectsApp.request(`/${PROJECT_ID}/sessions/${TOMBSTONED_SESSION_ID}/log?limit=40&missing_ok=1`);
    expect(tombstoned.status).toBe(404);
    expect(await tombstoned.json()).toEqual({ error: 'Not found' });
  });

  test('unknown thread still returns 404 even with missing_ok=1', async () => {
    storedPageResult = 'unknown_thread';
    const res = await projectsApp.request(`/${PROJECT_ID}/sessions/${VALID_SESSION_ID}/log?thread=ses_nope&missing_ok=1`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Unknown thread' });
  });

  test('valid session with a stored log answers 200 SessionLogPage with source store when missing_ok=1', async () => {
    storedPageResult = {
      session: { session_id: VALID_SESSION_ID },
      generation: 1,
      threads: [],
      thread_id: 'root',
      messages: [],
      has_more: false,
    };
    const res = await projectsApp.request(`/${PROJECT_ID}/sessions/${VALID_SESSION_ID}/log?limit=40&missing_ok=1`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      session: { session_id: VALID_SESSION_ID },
      generation: 1,
      threads: [],
      thread_id: 'root',
      messages: [],
      has_more: false,
      source: 'store',
    });
  });
});
