import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { SQL } from 'drizzle-orm';
import { RUNTIME_FLOOR_STAMP_VERSION } from './runtime-floor-policy';

let healthBodies: Array<Record<string, unknown>> = [];
const updateSets: Array<Record<string, unknown>> = [];
let sandboxRow: Record<string, unknown> | null = null;
let claimRestartWins = true;
let providerExecCalls = 0;

function updateBuilder() {
  const builder = {
    set: (values: Record<string, unknown>) => {
      updateSets.push(values);
      return builder;
    },
    where: () => builder,
    returning: async () => (claimRestartWins ? [{ sandboxId: 'sbx-1' }] : []),
    then: <T>(onFulfilled: (value: unknown[]) => T, onRejected?: (reason: unknown) => T) =>
      Promise.resolve([]).then(onFulfilled, onRejected),
  };
  return builder;
}

mock.module('../../shared/db', () => ({
  db: {
    update: () => updateBuilder(),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (sandboxRow ? [sandboxRow] : []),
        }),
      }),
    }),
    execute: async () => [],
  },
  withDbTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
  afterDbCommit: async (fn: () => unknown) => fn(),
  hasDatabase: true,
}));

const realRuntimeFetch = await import('../session-lifecycle/runtime-fetch');
mock.module('../session-lifecycle/runtime-fetch', () => ({
  ...realRuntimeFetch,
  sessionRuntimeFetch: async () => {
    const body = healthBodies.shift();
    if (!body) throw new Error('offline');
    return new Response(JSON.stringify(body), { status: 200 });
  },
}));

const realRuntimeMapping = await import('../runtime-session-mapping');
mock.module('../runtime-session-mapping', () => ({
  ...realRuntimeMapping,
  sandboxRuntimeEndpoint: async () => ({ url: 'http://ext.test:8000', headers: {} }),
}));

mock.module('../../platform/providers', () => ({
  getProvider: () => ({
    exec: async () => {
      providerExecCalls += 1;
      return { exitCode: 0, stdout: 'killed: 123\n', stderr: '' };
    },
  }),
}));

const { allowInitialTurnAtRuntimeFloor, watchInitialTurnRuntimeFloor } = await import('./runtime-floor');

function writtenMetadataFragment(
  set: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | null {
  const fragment = set?.metadata;
  if (!(fragment instanceof SQL)) return null;
  for (const chunk of fragment.queryChunks) {
    if (typeof chunk !== 'string') continue;
    try {
      const parsed = JSON.parse(chunk) as Record<string, unknown>;
      const value = parsed[key];
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // SQL chunks that are not the bound JSON payload.
    }
  }
  return null;
}

function writtenFloorRecord(set: Record<string, unknown> | undefined): Record<string, unknown> | null {
  return writtenMetadataFragment(set, 'runtimeFloor');
}

beforeEach(() => {
  healthBodies = [];
  updateSets.length = 0;
  sandboxRow = null;
  claimRestartWins = true;
  providerExecCalls = 0;
});

const NOW = Date.parse('2026-12-15T00:01:00.000Z');

const stagedHealth = {
  capabilities: ['runtime.log.v1'],
  runtime: { agentSwapPending: true, pinned: false, components: { agent: 'staged' } },
};

const unstagedHealth = {
  capabilities: ['runtime.log.v1'],
  runtime: { agentSwapPending: false, pinned: false },
};

const floorHealth = {
  capabilities: ['runtime.log.v1', 'harness.control-proxy.v1'],
};

const runningSandboxRow = (metadata: Record<string, unknown> = {}) => ({
  sandboxId: 'sbx-1',
  sessionId: 'sess-1',
  provider: 'cn-e2b',
  externalId: 'ext-1',
  status: 'active',
  metadata,
});

describe('allowInitialTurnAtRuntimeFloor', () => {
  test('stamps current and clears an old below spell when health serves the floor', async () => {
    healthBodies = [
      { capabilities: ['runtime.log.v1', 'harness.control-proxy.v1'] },
    ];
    const metadata = {
      runtimeFloor: {
        below: {
          externalId: 'ext-1',
          since: '2026-12-15T00:00:00.000Z',
          seenAt: '2026-12-15T00:00:00.000Z',
        },
      },
    };

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata,
      nowMs: Date.parse('2026-12-15T00:01:00.000Z'),
    });

    expect(allowed).toBe(true);
    expect(updateSets).toHaveLength(1);
    const record = writtenFloorRecord(updateSets[0]);
    expect(record?.below).toBeUndefined();
    expect(record?.current).toMatchObject({
      externalId: 'ext-1',
      version: RUNTIME_FLOOR_STAMP_VERSION,
    });
  });

  test('holds and records a below spell when the daemon lacks a floor capability', async () => {
    healthBodies = [{ capabilities: ['runtime.log.v1'] }];
    const nowMs = Date.parse('2026-12-15T00:01:00.000Z');

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
      nowMs,
    });

    expect(allowed).toBe(false);
    expect(updateSets).toHaveLength(1);
    const record = writtenFloorRecord(updateSets[0]);
    expect(record?.current).toBeUndefined();
    expect(record?.below).toEqual({
      externalId: 'ext-1',
      since: new Date(nowMs).toISOString(),
      seenAt: new Date(nowMs).toISOString(),
    });
  });

  test('keeps the existing spell start when the box stays below the floor', async () => {
    const since = '2026-12-15T00:00:00.000Z';
    const nowMs = Date.parse('2026-12-15T00:01:00.000Z');
    healthBodies = [{ capabilities: ['runtime.log.v1'] }];

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {
        runtimeFloor: {
          below: { externalId: 'ext-1', since, seenAt: since },
        },
      },
      nowMs,
    });

    expect(allowed).toBe(false);
    const record = writtenFloorRecord(updateSets[0]);
    expect(record?.below).toEqual({
      externalId: 'ext-1',
      since,
      seenAt: new Date(nowMs).toISOString(),
    });
  });

  test('allows the turn unstamped when health cannot be read', async () => {
    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
    });

    expect(allowed).toBe(true);
    expect(updateSets).toEqual([]);
  });

  test('stops an already-staged daemon before releasing the first turn', async () => {
    healthBodies = [stagedHealth];
    const scheduled: Promise<void>[] = [];

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
      nowMs: NOW,
      restart: { sessionId: 'sess-1', provider: 'cn-e2b' },
      scheduleWatch: (work) => scheduled.push(work),
    });

    expect(allowed).toBe(false);
    expect(providerExecCalls).toBe(1);
    expect(scheduled).toEqual([]);
    expect(writtenFloorRecord(updateSets[0])?.below).toEqual({
      externalId: 'ext-1',
      since: new Date(NOW).toISOString(),
      seenAt: new Date(NOW).toISOString(),
    });
    expect(writtenMetadataFragment(updateSets[1], 'runtimeFloorRestart')).toEqual({
      externalId: 'ext-1',
      at: new Date(NOW).toISOString(),
    });
  });

  test('does not restart a staged daemon while a turn is in flight', async () => {
    healthBodies = [{ ...stagedHealth, turn_in_flight: true }];
    const scheduled: Promise<void>[] = [];

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
      nowMs: NOW,
      restart: { sessionId: 'sess-1', provider: 'cn-e2b' },
      scheduleWatch: (work) => scheduled.push(work),
    });

    expect(allowed).toBe(false);
    expect(providerExecCalls).toBe(0);
    expect(scheduled).toEqual([]);
  });

  test('does not restart a pinned daemon', async () => {
    healthBodies = [
      { capabilities: ['runtime.log.v1'], runtime: { pinned: true, agentSwapPending: true } },
    ];
    const scheduled: Promise<void>[] = [];

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
      nowMs: NOW,
      restart: { sessionId: 'sess-1', provider: 'cn-e2b' },
      scheduleWatch: (work) => scheduled.push(work),
    });

    expect(allowed).toBe(false);
    expect(providerExecCalls).toBe(0);
    expect(scheduled).toEqual([]);
  });

  test('watches an unstaged daemon and stops it once it stages', async () => {
    sandboxRow = runningSandboxRow();
    healthBodies = [unstagedHealth, unstagedHealth, stagedHealth];
    let clock = NOW;
    const scheduled: Promise<void>[] = [];

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
      nowMs: clock,
      restart: { sessionId: 'sess-1', provider: 'cn-e2b' },
      watch: {
        pollIntervalMs: 5,
        maxMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
      scheduleWatch: (work) => scheduled.push(work),
    });

    expect(allowed).toBe(false);
    expect(scheduled).toHaveLength(1);
    await scheduled[0];

    expect(providerExecCalls).toBe(1);
    expect(updateSets.some((set) => writtenMetadataFragment(set, 'runtimeFloorRestart') !== null)).toBe(true);
  });

  test('keeps watching a slow cn-e2b download past the open-path staging budget', async () => {
    sandboxRow = runningSandboxRow();
    healthBodies = [...Array(30).fill(unstagedHealth), stagedHealth];
    let clock = NOW;
    const scheduled: Promise<void>[] = [];

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {},
      nowMs: clock,
      restart: { sessionId: 'sess-1', provider: 'cn-e2b' },
      watch: {
        pollIntervalMs: 5_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
      scheduleWatch: (work) => scheduled.push(work),
    });

    expect(allowed).toBe(false);
    expect(scheduled).toHaveLength(1);
    await scheduled[0];

    expect(clock - NOW).toBe(150_000);
    expect(providerExecCalls).toBe(1);
    expect(updateSets.some((set) => writtenMetadataFragment(set, 'runtimeFloorRestart') !== null)).toBe(true);
  });

  test('schedules the watch when a held first turn starts after the open-path staging budget', async () => {
    healthBodies = [unstagedHealth];
    const scheduled: Promise<void>[] = [];
    const since = new Date(NOW - 150_000).toISOString();

    const allowed = await allowInitialTurnAtRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      metadata: {
        runtimeFloor: {
          below: { externalId: 'ext-1', since, seenAt: since },
        },
      },
      nowMs: NOW,
      restart: { sessionId: 'sess-1', provider: 'cn-e2b' },
      watch: {
        pollIntervalMs: 1,
        maxMs: 10,
        now: () => 0,
        sleep: async () => {},
      },
      scheduleWatch: (work) => scheduled.push(work),
    });

    expect(allowed).toBe(false);
    expect(scheduled).toHaveLength(1);
    await scheduled[0];
  });

  test('stamps a watched daemon that reaches the floor without stopping it', async () => {
    sandboxRow = runningSandboxRow();
    healthBodies = [floorHealth];
    let clock = NOW;

    await watchInitialTurnRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      watch: {
        pollIntervalMs: 5,
        maxMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });

    expect(providerExecCalls).toBe(0);
    expect(writtenFloorRecord(updateSets[0])?.current).toMatchObject({
      externalId: 'ext-1',
      version: RUNTIME_FLOOR_STAMP_VERSION,
    });
  });

  test('does not stop the watched daemon while an accepted turn is active', async () => {
    sandboxRow = runningSandboxRow({
      activeTurns: {
        'turn-1': {
          token: 'turn-1',
          state: 'active',
          runtimeSessionId: 'runtime-1',
          messageId: 'msg_1',
          startedAtMs: NOW,
        },
      },
    });
    healthBodies = [stagedHealth];
    let clock = NOW;

    await watchInitialTurnRuntimeFloor({
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      watch: {
        pollIntervalMs: 5,
        maxMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });

    expect(providerExecCalls).toBe(0);
    expect(updateSets).toEqual([]);
  });
});
