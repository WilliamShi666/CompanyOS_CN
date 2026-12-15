import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { SQL } from 'drizzle-orm';
import { RUNTIME_FLOOR_STAMP_VERSION } from './runtime-floor-policy';

let healthBodies: Array<Record<string, unknown>> = [];
const updateSets: Array<Record<string, unknown>> = [];

mock.module('../../shared/db', () => ({
  db: {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updateSets.push(values);
        return { where: async () => [] };
      },
    }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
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

const { allowInitialTurnAtRuntimeFloor } = await import('./runtime-floor');

function writtenFloorRecord(set: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const fragment = set?.metadata;
  if (!(fragment instanceof SQL)) return null;
  for (const chunk of fragment.queryChunks) {
    if (typeof chunk !== 'string') continue;
    try {
      const parsed = JSON.parse(chunk) as { runtimeFloor?: Record<string, unknown> };
      if (parsed.runtimeFloor) return parsed.runtimeFloor;
    } catch {
      // SQL chunks that are not the bound JSON payload.
    }
  }
  return null;
}

beforeEach(() => {
  healthBodies = [];
  updateSets.length = 0;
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
});
