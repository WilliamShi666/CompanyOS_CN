import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { projectSessions } from '@kortix/db';
import * as realDb from '../shared/db';

type TeamSessionRow = typeof projectSessions.$inferSelect;

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PROJECT_ID = '11111111-1111-4111-8111-222222222222';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ACCOUNT_ID = '22222222-2222-4222-8222-333333333333';
const LEAD_ID = '33333333-3333-4333-8333-111111111111';
const MATE_A_ID = '33333333-3333-4333-8333-222222222222';
const MATE_B_ID = '33333333-3333-4333-8333-333333333333';
const UNRELATED_ID = '33333333-3333-4333-8333-444444444444';
const FORGED_ID = '33333333-3333-4333-8333-555555555555';
const OTHER_LEAD_ID = '33333333-3333-4333-8333-666666666666';
const OTHER_MATE_ID = '33333333-3333-4333-8333-777777777777';
const DELETED_LEAD_ID = '33333333-3333-4333-8333-888888888888';

let rows: TeamSessionRow[] = [];
const dialect = new PgDialect();

function teamRow(
  sessionId: string,
  metadata: Record<string, unknown> = {},
  overrides: Partial<TeamSessionRow> = {},
): TeamSessionRow {
  return {
    sessionId,
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    branchName: sessionId,
    parentSessionId: null,
    createdBy: '44444444-4444-4444-8444-444444444444',
    agentName: 'agent',
    harness: 'pi',
    harnessOptions: {},
    status: 'running',
    visibility: 'project',
    origin: 'user',
    initiatorType: 'member',
    initiatorId: null,
    spaceId: null,
    sandboxId: null,
    runtimeUrl: null,
    createdAt: new Date('2026-12-15T00:00:00.000Z'),
    updatedAt: new Date('2026-12-15T00:00:00.000Z'),
    metadata,
    ...overrides,
  } as TeamSessionRow;
}

function live(row: TeamSessionRow): boolean {
  return typeof (row.metadata as Record<string, unknown> | null)?.deletedAt !== 'string';
}

function evaluate(condition: unknown): TeamSessionRow[] {
  const compiled = dialect.sqlToQuery(condition as SQL);
  const text = compiled.sql;
  const params = compiled.params.map((value) => String(value));

  if (text.includes("metadata\"->>'team_lead'")) {
    const projectId = params[0]!;
    const accountId = params[1]!;
    const leadId = params[2]!;
    if (text.includes(' or (')) {
      return rows.filter((row) =>
        row.projectId === projectId &&
        row.accountId === accountId &&
        live(row) &&
        (row.sessionId === leadId ||
          (row.metadata as Record<string, unknown>)?.team_lead === leadId &&
          (row.metadata as Record<string, unknown>)?.spawned_by_session === leadId));
    }
    return rows.filter((row) =>
      row.projectId === projectId &&
      row.accountId === accountId &&
      live(row) &&
      (row.metadata as Record<string, unknown>)?.team_lead === leadId &&
      (row.metadata as Record<string, unknown>)?.spawned_by_session === leadId);
  }

  if (text.includes('"session_id" = $1')) {
    return rows.filter((row) => row.sessionId === params[0]);
  }
  throw new Error(`Unexpected team-access query: ${text}`);
}

const db = {
  select: () => ({
    from: (table: unknown) => {
      if (table !== projectSessions) throw new Error('Unexpected table in team-access test');
      let current = [...rows];
      const chain = {
        where: (condition: unknown) => {
          current = evaluate(condition);
          return chain;
        },
        orderBy: (...args: unknown[]) => {
          const first = args[0] as SQL | undefined;
          const leadId = first ? String(dialect.sqlToQuery(first).params[0] ?? '') : '';
          current.sort((left, right) =>
            Number(right.sessionId === leadId) - Number(left.sessionId === leadId));
          return chain;
        },
        limit: async (count: number) => current.slice(0, count),
      };
      return chain;
    },
  }),
};

mock.module('../shared/db', () => ({
  ...realDb,
  db,
  hasDatabase: true,
}));

const {
  isTeamOperation,
  isTeammateOf,
  loadTeamCircleRows,
  loadTeamContext,
  teamAllowsOperation,
  teamAllowsRecipient,
  teamAllowsSelfOperation,
  teamAllowsSessionRead,
  teamAllowsTasks,
} = await import('./team-access');

const LEAD = teamRow(LEAD_ID, { agent_handle: 'lead' });
const MATE_A = teamRow(MATE_A_ID, {
  agent_handle: 'mate-a',
  team_lead: LEAD_ID,
  spawned_by_session: LEAD_ID,
});
const MATE_B = teamRow(MATE_B_ID, {
  agent_handle: 'mate-b',
  team_lead: LEAD_ID,
  spawned_by_session: LEAD_ID,
});
const UNRELATED = teamRow(UNRELATED_ID, { agent_handle: 'unrelated' });
const FORGED = teamRow(FORGED_ID, { agent_handle: 'forged', team_lead: LEAD_ID });
const OTHER_LEAD = teamRow(OTHER_LEAD_ID, { agent_handle: 'other-lead' });
const OTHER_MATE = teamRow(OTHER_MATE_ID, {
  agent_handle: 'other-mate',
  team_lead: OTHER_LEAD_ID,
  spawned_by_session: OTHER_LEAD_ID,
});
const DELETED_LEAD = teamRow(DELETED_LEAD_ID, {
  agent_handle: 'deleted-lead',
  deletedAt: '2026-12-15T01:00:00.000Z',
});

function resetRows(): void {
  rows = [LEAD, MATE_A, MATE_B, UNRELATED, FORGED, OTHER_LEAD, OTHER_MATE, DELETED_LEAD];
}

describe('team-access', () => {
  beforeEach(resetRows);

  test('requires team_lead and server-managed spawned_by_session to name the same lead', () => {
    expect(isTeammateOf(MATE_A.metadata, LEAD_ID)).toBe(true);
    expect(isTeammateOf(FORGED.metadata, LEAD_ID)).toBe(false);
    expect(isTeammateOf(UNRELATED.metadata, LEAD_ID)).toBe(false);
  });

  test('loads the verified team circle with the lead first', async () => {
    const circle = await loadTeamCircleRows({ session: MATE_A, teamLeadSessionId: LEAD_ID });
    expect(circle.map((row) => row.sessionId)).toEqual([LEAD_ID, MATE_A_ID, MATE_B_ID]);
  });

  test('resolves a teammate context only when the lead is live and in the same project and account', async () => {
    expect(await loadTeamContext(MATE_A_ID, PROJECT_ID, ACCOUNT_ID)).toMatchObject({
      role: 'teammate',
      leadSessionId: LEAD_ID,
    });
    expect(await loadTeamContext(FORGED_ID, PROJECT_ID, ACCOUNT_ID)).toBeNull();
    expect(await loadTeamContext(MATE_A_ID, OTHER_PROJECT_ID, ACCOUNT_ID)).toBeNull();
    expect(await loadTeamContext(MATE_A_ID, PROJECT_ID, OTHER_ACCOUNT_ID)).toBeNull();

    rows = rows.concat(teamRow('66666666-6666-4666-8666-666666666666', {
      team_lead: DELETED_LEAD_ID,
      spawned_by_session: DELETED_LEAD_ID,
    }));
    expect(await loadTeamContext('66666666-6666-4666-8666-666666666666', PROJECT_ID, ACCOUNT_ID)).toBeNull();
  });

  test('requires a verified teammate for lead-side team membership', async () => {
    expect((await loadTeamContext(LEAD_ID, PROJECT_ID, ACCOUNT_ID, { requireMember: true }))?.role).toBe('lead');
    rows = rows.filter((row) => row.sessionId !== MATE_A_ID && row.sessionId !== MATE_B_ID);
    expect(await loadTeamContext(LEAD_ID, PROJECT_ID, ACCOUNT_ID, { requireMember: true })).toBeNull();
  });

  test('allows the lead and verified teammates to use the shared task list, but refuses forged and cross-boundary callers', async () => {
    expect(await teamAllowsTasks(LEAD_ID, LEAD_ID, PROJECT_ID, ACCOUNT_ID)).toBe(true);
    expect(await teamAllowsTasks(MATE_A_ID, LEAD_ID, PROJECT_ID, ACCOUNT_ID)).toBe(true);
    expect(await teamAllowsTasks(FORGED_ID, LEAD_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false);
    expect(await teamAllowsTasks(UNRELATED_ID, LEAD_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false);
    expect(await teamAllowsTasks(MATE_A_ID, LEAD_ID, OTHER_PROJECT_ID, ACCOUNT_ID)).toBe(false);
    expect(await teamAllowsTasks(MATE_A_ID, LEAD_ID, PROJECT_ID, OTHER_ACCOUNT_ID)).toBe(false);
  });

  test('refuses task access when the lead is deleted or the caller is tombstoned', async () => {
    rows = rows.map((row) => row.sessionId === LEAD_ID
      ? { ...row, metadata: { ...(row.metadata as Record<string, unknown>), deletedAt: '2026-12-15T01:00:00.000Z' } }
      : row);
    expect(await teamAllowsTasks(MATE_A_ID, LEAD_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false);

    resetRows();
    rows = rows.map((row) => row.sessionId === MATE_A_ID
      ? { ...row, metadata: { ...(row.metadata as Record<string, unknown>), deletedAt: '2026-12-15T01:00:00.000Z' } }
      : row);
    expect(await teamAllowsTasks(MATE_A_ID, LEAD_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false);
  });

  test('lets a verified team operate on itself only for peer-message and reachable routes', async () => {
    expect(await teamAllowsSelfOperation({
      callerSessionId: MATE_A_ID,
      routeSessionId: MATE_A_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(true);
    expect(await teamAllowsSelfOperation({
      callerSessionId: MATE_A_ID,
      routeSessionId: LEAD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
    expect(await teamAllowsSelfOperation({
      callerSessionId: FORGED_ID,
      routeSessionId: FORGED_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
  });

  test('limits peer-message recipients to the lead and verified teammates in the same project and account', () => {
    const sender = { projectId: PROJECT_ID, accountId: ACCOUNT_ID };
    expect(teamAllowsRecipient({ teamLeadSessionId: LEAD_ID, projectId: PROJECT_ID, sender, recipient: LEAD })).toBe(true);
    expect(teamAllowsRecipient({ teamLeadSessionId: LEAD_ID, projectId: PROJECT_ID, sender, recipient: MATE_B })).toBe(true);
    expect(teamAllowsRecipient({ teamLeadSessionId: LEAD_ID, projectId: PROJECT_ID, sender, recipient: UNRELATED })).toBe(false);
    expect(teamAllowsRecipient({ teamLeadSessionId: LEAD_ID, projectId: PROJECT_ID, sender, recipient: FORGED })).toBe(false);
    expect(teamAllowsRecipient({ teamLeadSessionId: LEAD_ID, projectId: PROJECT_ID, sender, recipient: OTHER_MATE })).toBe(false);
    expect(teamAllowsRecipient({
      teamLeadSessionId: LEAD_ID,
      projectId: OTHER_PROJECT_ID,
      sender,
      recipient: LEAD,
    })).toBe(false);
    expect(teamAllowsRecipient({
      teamLeadSessionId: LEAD_ID,
      projectId: PROJECT_ID,
      sender,
      recipient: { ...MATE_B, accountId: OTHER_ACCOUNT_ID },
    })).toBe(false);
  });

  test('lets a verified teammate read its own team circle but never an unrelated session or another team', async () => {
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: MATE_A_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(true);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: LEAD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(true);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: MATE_B_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(true);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: UNRELATED_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: OTHER_MATE_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: OTHER_LEAD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
    expect(await teamAllowsSessionRead({
      callerSessionId: LEAD_ID,
      targetSessionId: MATE_A_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(true);
  });

  test('refuses reads across projects or accounts and when the target is deleted', async () => {
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: LEAD_ID,
      projectId: OTHER_PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: LEAD_ID,
      projectId: PROJECT_ID,
      accountId: OTHER_ACCOUNT_ID,
    })).toBe(false);

    rows = rows.map((row) => row.sessionId === MATE_B_ID
      ? { ...row, metadata: { ...(row.metadata as Record<string, unknown>), deletedAt: '2026-12-15T01:00:00.000Z' } }
      : row);
    expect(await teamAllowsSessionRead({
      callerSessionId: MATE_A_ID,
      targetSessionId: MATE_B_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
    })).toBe(false);
  });

  test('maps only team task, peer-message, reachable and read operations to the verified team scope', async () => {
    expect(isTeamOperation('sessions.tasks.list')).toBe(true);
    expect(isTeamOperation('sessions.tasks.update')).toBe(true);
    expect(isTeamOperation('sessions.peer_messages.send')).toBe(true);
    expect(isTeamOperation('sessions.reachable.list')).toBe(true);
    expect(isTeamOperation('sessions.get')).toBe(true);
    expect(isTeamOperation('sessions.lookup')).toBe(true);
    expect(isTeamOperation('sessions.log.get')).toBe(true);
    expect(isTeamOperation('sessions.delete')).toBe(false);

    expect(await teamAllowsOperation({
      operationId: 'sessions.tasks.update',
      callerSessionId: MATE_A_ID,
      routeSessionId: LEAD_ID,
      projectId: PROJECT_ID,
    })).toBe(true);
    expect(await teamAllowsOperation({
      operationId: 'sessions.tasks.update',
      callerSessionId: FORGED_ID,
      routeSessionId: LEAD_ID,
      projectId: PROJECT_ID,
    })).toBe(false);
    expect(await teamAllowsOperation({
      operationId: 'sessions.peer_messages.send',
      callerSessionId: MATE_A_ID,
      routeSessionId: MATE_A_ID,
      projectId: PROJECT_ID,
    })).toBe(true);
    expect(await teamAllowsOperation({
      operationId: 'sessions.get',
      callerSessionId: MATE_A_ID,
      routeSessionId: MATE_B_ID,
      projectId: PROJECT_ID,
    })).toBe(true);
    expect(await teamAllowsOperation({
      operationId: 'sessions.get',
      callerSessionId: MATE_A_ID,
      routeSessionId: UNRELATED_ID,
      projectId: PROJECT_ID,
    })).toBe(false);
    expect(await teamAllowsOperation({
      operationId: 'sessions.log.get',
      callerSessionId: MATE_A_ID,
      routeSessionId: LEAD_ID,
      projectId: PROJECT_ID,
    })).toBe(true);
    expect(await teamAllowsOperation({
      operationId: 'sessions.delete',
      callerSessionId: MATE_A_ID,
      routeSessionId: LEAD_ID,
      projectId: PROJECT_ID,
    })).toBe(false);
  });
});
