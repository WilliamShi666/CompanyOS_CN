import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { projectSessions } from '@kortix/db';

const dialect = new PgDialect();
const selectQueries: Array<{ sql: string; params: unknown[] }> = [];
let candidateRows: Array<{ sessionId: string }> = [];
const transitioned: string[] = [];

mock.module('../../shared/db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table === projectSessions) {
            const compiled = dialect.sqlToQuery(condition as never);
            selectQueries.push({ sql: compiled.sql, params: compiled.params });
            return {
              orderBy: () => ({
                limit: async () => candidateRows,
              }),
            };
          }
          return Promise.resolve([]);
        },
      }),
    }),
  },
}));

mock.module('../../billing/services/compute-metering', () => ({
  pauseComputeSession: async () => {},
}));

mock.module('../session-lifecycle/status-transitions', () => ({
  transitionSession: async (_name: string, sessionId: string) => {
    transitioned.push(sessionId);
    return true;
  },
}));

const { reconcileStuckActiveSessions } = await import('./stuck-sessions');

describe('reconcileStuckActiveSessions — live provisioning build protection', () => {
  beforeEach(() => {
    selectQueries.length = 0;
    candidateRows = [];
    transitioned.length = 0;
  });

  test('excludes sessions whose provisioning sandbox has a fresh updated_at within the cutoff while keeping deletedAt bypass', async () => {
    const now = new Date('2026-12-11T10:55:00.000Z');
    await reconcileStuckActiveSessions(now);

    expect(selectQueries).toHaveLength(1);
    const { sql, params } = selectQueries[0]!;
    // Must exclude active boxes AND live provisioning boxes whose updated_at is fresh.
    expect(sql).toContain("sb.status = 'active'");
    expect(sql).toContain("sb.status = 'provisioning' and sb.updated_at >=");
    // Must preserve the tombstone bypass for deleted sessions.
    expect(sql).toContain("deletedAt");
    // Cutoff ISO timestamp must be bound into the query parameters.
    const cutoffIso = new Date(now.getTime() - 15 * 60_000).toISOString();
    expect(params).toContain(cutoffIso);
  });
});
