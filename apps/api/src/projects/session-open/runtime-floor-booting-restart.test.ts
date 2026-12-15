import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { sessionSandboxes } from '@kortix/db';

let healthBodies: Array<Record<string, unknown>> = [];
let providerExecCalls = 0;
const updateSets: Array<Record<string, unknown>> = [];

function statement() {
  const builder = {
    from: () => builder,
    where: () => builder,
    limit: () => builder,
    set: (values: Record<string, unknown>) => {
      updateSets.push(values);
      return builder;
    },
    returning: async () => [{ sandboxId: 'sbx-1' }],
    then: <T>(onFulfilled: (value: unknown[]) => T) => Promise.resolve([]).then(onFulfilled),
  };
  return builder;
}

mock.module('../../shared/db', () => ({
  db: {
    select: () => statement(),
    update: () => statement(),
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

const { holdBelowRuntimeFloor } = await import('./runtime-floor');

const NOW = Date.now();
const since = new Date(NOW - 10_000).toISOString();

function row(
  metadata: Record<string, unknown>,
  status = 'active',
): typeof sessionSandboxes.$inferSelect {
  return {
    sandboxId: 'sbx-1',
    sessionId: 'sess-1',
    projectId: 'proj-1',
    accountId: 'acct-1',
    provider: 'cn-e2b',
    externalId: 'ext-1',
    baseUrl: null,
    status,
    config: {},
    metadata,
    lastUsedAt: null,
    deadlineAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as typeof sessionSandboxes.$inferSelect;
}

const args = {
  loaded: { row: {} as never, userId: 'user-1' },
  visible: {
    row: {
      status: 'active',
      sandboxProvider: 'cn-e2b',
      baseRef: null,
      agentName: 'eng-builder',
      runtimeSessionId: null,
      accountId: 'acct-1',
      metadata: null,
    },
  },
  projectId: 'proj-1',
  sessionId: 'sess-1',
};

const belowSpell = {
  runtimeFloor: {
    below: { externalId: 'ext-1', since, seenAt: since },
  },
};

const heldInitialTurn = {
  token: 'turn-1',
  state: 'delivering',
  messageId: 'msg_1',
  startedAtMs: NOW - 10_000,
};

const acceptedTurn = {
  token: 'turn-1',
  state: 'active',
  messageId: 'msg_1',
  startedAtMs: NOW - 10_000,
};

const stagedHealth = {
  capabilities: ['runtime.log.v1'],
  runtime: { agentSwapPending: true, pinned: false, components: { agent: 'staged' } },
};

beforeEach(() => {
  healthBodies = [];
  providerExecCalls = 0;
  updateSets.length = 0;
});

describe('holdBelowRuntimeFloor while the harness is booting', () => {
  test('restarts a staged daemon when the first prompt is only held (delivering)', async () => {
    healthBodies = [stagedHealth];
    const result = await holdBelowRuntimeFloor(
      args,
      row({ ...belowSpell, activeTurns: { 'turn-1': heldInitialTurn } }),
      'ext-1',
      null,
      true,
    );

    expect(providerExecCalls).toBe(1);
    expect(result?.stage).toBe('starting');
    expect(result?.reason).toBe('runtime_updating');
  });

  test('does not restart while the daemon reports a turn in flight', async () => {
    healthBodies = [{ ...stagedHealth, turn_in_flight: true }];
    const result = await holdBelowRuntimeFloor(
      args,
      row({ ...belowSpell, activeTurns: { 'turn-1': heldInitialTurn } }),
      'ext-1',
      null,
      true,
    );

    expect(providerExecCalls).toBe(0);
    expect(result?.stage).toBe('starting');
    expect(result?.reason).toBe('runtime_updating');
  });

  test('does not restart while an accepted turn is active', async () => {
    healthBodies = [stagedHealth];
    const result = await holdBelowRuntimeFloor(
      args,
      row({ ...belowSpell, activeTurns: { 'turn-1': acceptedTurn } }),
      'ext-1',
      null,
      true,
    );

    expect(providerExecCalls).toBe(0);
    expect(result?.stage).toBe('starting');
  });

  test('holds while the daemon has not staged the current build yet', async () => {
    healthBodies = [{ capabilities: ['runtime.log.v1'], runtime: { agentSwapPending: false } }];
    const result = await holdBelowRuntimeFloor(
      args,
      row({ ...belowSpell, activeTurns: { 'turn-1': heldInitialTurn } }),
      'ext-1',
      null,
      true,
    );

    expect(providerExecCalls).toBe(0);
    expect(result?.stage).toBe('starting');
    expect(result?.reason).toBe('runtime_updating');
  });

  test('serves a booting box whose daemon already lists every floor capability', async () => {
    healthBodies = [
      { capabilities: ['runtime.log.v1', 'harness.control-proxy.v1'], runtime: { pinned: false } },
    ];
    const result = await holdBelowRuntimeFloor(
      args,
      row({ ...belowSpell, activeTurns: { 'turn-1': heldInitialTurn } }),
      'ext-1',
      null,
      true,
    );

    expect(providerExecCalls).toBe(0);
    expect(result).toBeNull();
  });
});
