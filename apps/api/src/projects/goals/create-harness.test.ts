import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { CreateSessionCommand } from '../session-lifecycle';
import type { ProjectRow } from '../lib/serializers';
import type { GoalRow } from './store';

const PROJECT_ID = '00000000-0000-4000-a000-000000095001';
const ACCOUNT_ID = '00000000-0000-4000-a000-000000095002';
const USER_ID = '00000000-0000-4000-a000-000000095003';
const DRIVE_ID = '00000000-0000-4000-a000-000000095004';

const inserted: Array<Record<string, unknown>> = [];
const sessionCommands: CreateSessionCommand[] = [];

const project = {
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'synthetic-goal-harness',
  repoUrl: 'https://example.test/synthetic.git',
  defaultBranch: 'main',
  manifestPath: 'kortix.yaml',
  status: 'active',
  metadata: { experimental: { goals: true, reminders: true } },
  lastOpenedAt: null,
  createdAt: new Date('2026-12-11T12:00:00.000Z'),
  updatedAt: new Date('2026-12-11T12:00:00.000Z'),
} as unknown as ProjectRow;

function goalRow(values: Record<string, unknown>): GoalRow {
  const now = new Date('2026-12-11T12:00:00.000Z');
  return {
    goalId: values.goalId as string,
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    revision: 1,
    generation: 1,
    title: values.title as string,
    brief: (values.brief as string | undefined) ?? '',
    state: (values.state as GoalRow['state'] | undefined) ?? 'draft',
    waitingOn: null,
    chaseAt: null,
    summary: '',
    pausedAt: null,
    pausedByUserId: null,
    stoppedAt: null,
    stoppedByUserId: null,
    blockedReason: null,
    assignedUserId: null,
    createdByUserId: USER_ID,
    agent: (values.agent as string | null | undefined) ?? null,
    harness: (values.harness as string | null | undefined) ?? null,
    harnessOptions: (values.harnessOptions as Record<string, unknown> | undefined) ?? {},
    space: null,
    driveId: DRIVE_ID,
    folder: values.folder as string,
    boxFolder: values.boxFolder as string,
    slug: values.slug as string,
    ownerSessionId: (values.ownerSessionId as string | null | undefined) ?? null,
    verifierSessionId: null,
    sessions: (values.sessions as GoalRow['sessions'] | undefined) ?? [],
    criteriaRevision: 0,
    criteria: [],
    verification: null,
    verificationAttempts: 0,
    heartbeatReminderId: null,
    heartbeatEvery: '4h',
    nextWakeAt: null,
    lastWakeAt: null,
    maxWakesPerDay: 12,
    wakeDay: null,
    wakesToday: 0,
    maxSessions: 10,
    setup: (values.setup as Record<string, unknown> | undefined) ?? {},
    provenance: 'api' as const,
    createdAt: now,
    updatedAt: now,
  };
}

const realStore = await import('./store');
mock.module('./store', () => ({
  ...realStore,
  getGoal: async () => null,
  goalOfSession: async () => null,
  goalFolderTaken: async () => false,
  insertGoal: async (values: Record<string, unknown>) => {
    inserted.push(values);
    return goalRow(values);
  },
}));

const realDrives = await import('../../drives/service');
mock.module('../../drives/service', () => ({
  ...realDrives,
  ensureProjectDrive: async () => ({ driveId: DRIVE_ID }),
  ensurePersonalFolder: async () => '/Users/synthetic',
  reconcileSessionDrives: async () => {},
}));

const realVolumeOps = await import('../../memory/volume-ops');
mock.module('../../memory/volume-ops', () => ({
  ...realVolumeOps,
  volumeOps: () => ({
    available: () => true,
    stat: async () => null,
  }),
}));

const realLifecycle = await import('../session-lifecycle');
mock.module('../session-lifecycle', () => ({
  ...realLifecycle,
  createSession: async (command: CreateSessionCommand) => {
    sessionCommands.push(command);
    return { status: 'created' as const, row: { sessionId: command.body.session_id } as never };
  },
}));

const { createGoal } = await import('./service');
const { goalEffects } = await import('./effects');
const { goalHarnessBody } = await import('./rules');
const { serializeGoal } = await import('./serialize');

const userActor = { kind: 'user' as const, userId: USER_ID, isAdmin: false };
const ctx = { project, actor: userActor };

beforeEach(() => {
  inserted.length = 0;
  sessionCommands.length = 0;
});

describe('goal harness persistence', () => {
  test('createGoal stores the selected harness and options for the goal sessions', async () => {
    const row = await createGoal(ctx, {
      goal_id: '00000000-0000-4000-a000-000000095101',
      brief: 'Run the quarterly review\nOn Hermes.',
      agent: 'worker',
      harness: 'hermes',
      harness_options: { approval_policy: 'accept-edits' },
    });

    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      agent: 'worker',
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
    });
    expect(row).toMatchObject({
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
    });
  });

  test('createGoal keeps the harness unset when the caller does not select one', async () => {
    await createGoal(ctx, {
      goal_id: '00000000-0000-4000-a000-000000095102',
      brief: 'Run the quarterly review',
      agent: 'worker',
    });

    expect(inserted[0]).toMatchObject({ harness: null, harnessOptions: {} });
  });

  test('createGoal refuses harness_options without a harness and invalid options before inserting', async () => {
    await expect(
      createGoal(ctx, {
        goal_id: '00000000-0000-4000-a000-000000095103',
        brief: 'Run the quarterly review',
        agent: 'worker',
        harness_options: { approval_policy: 'accept-edits' },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'goal_invalid' });

    await expect(
      createGoal(ctx, {
        goal_id: '00000000-0000-4000-a000-000000095104',
        brief: 'Run the quarterly review',
        agent: 'worker',
        harness: 'hermes',
        harness_options: { approval_policy: 'always' },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'goal_invalid' });

    expect(inserted).toEqual([]);
  });

  test('serializeGoal exposes the stored harness and options to clients', () => {
    const row = goalRow({
      goalId: '00000000-0000-4000-a000-000000095105',
      title: 'Synthetic SLA summary',
      folder: '/Users/synthetic/Goals/synthetic-sla-summary',
      boxFolder: '/drives/me/Goals/synthetic-sla-summary',
      slug: 'synthetic-sla-summary',
      agent: 'worker',
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
    });

    expect(serializeGoal(row, userActor)).toMatchObject({
      harness: 'hermes',
      harness_options: { approval_policy: 'accept-edits' },
    });
  });
});

describe('goal harness session propagation', () => {
  test('goalHarnessBody sends harness and options only when the goal selected a harness', () => {
    expect(goalHarnessBody({ harness: 'hermes', harnessOptions: { approval_policy: 'accept-edits' } })).toEqual({
      harness: 'hermes',
      harness_options: { approval_policy: 'accept-edits' },
    });
    expect(goalHarnessBody({ harness: 'pi', harnessOptions: null })).toEqual({ harness: 'pi', harness_options: {} });
    expect(goalHarnessBody({ harness: null, harnessOptions: {} })).toEqual({});
    expect(goalHarnessBody({})).toEqual({});
  });

  test('liveEffects.createSession forwards the goal harness and options into session create', async () => {
    const result = await goalEffects().createSession({
      project,
      userId: USER_ID,
      sessionId: '00000000-0000-4000-a000-000000096001',
      agent: 'worker',
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
      name: 'Synthetic SLA summary',
      metadata: { unattended: 'true', goal_id: '00000000-0000-4000-a000-000000095101', goal_role: 'owner' },
    });

    expect(result).toEqual({ sessionId: '00000000-0000-4000-a000-000000096001' });
    expect(sessionCommands).toHaveLength(1);
    expect(sessionCommands[0]!.body).toMatchObject({
      session_id: '00000000-0000-4000-a000-000000096001',
      agent_name: 'worker',
      harness: 'hermes',
      harness_options: { approval_policy: 'accept-edits' },
    });
  });

  test('liveEffects.createSession omits harness fields when the goal inherits its agent config', async () => {
    await goalEffects().createSession({
      project,
      userId: USER_ID,
      sessionId: '00000000-0000-4000-a000-000000096002',
      agent: 'worker',
      harness: null,
      harnessOptions: {},
      name: 'Synthetic SLA summary',
      metadata: { unattended: 'true', goal_id: '00000000-0000-4000-a000-000000095101', goal_role: 'owner' },
    });

    expect(sessionCommands[0]!.body).not.toHaveProperty('harness');
    expect(sessionCommands[0]!.body).not.toHaveProperty('harness_options');
  });
});
