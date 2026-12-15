/**
 * End-to-end lifecycle & failure tests for Goals setup, Draft -> Active
 * activation, and immediate owner-session failure propagation (BUG-04).
 *
 * Uses in-memory store/effects/drive fakes in its own isolated test file so it
 * executes deterministically in milliseconds with zero external DB required.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { GoalEventInput, GoalRow } from './store';
import type { ProjectRow } from '../lib/serializers';

const PROJECT_ID = '00000000-0000-4000-a000-000000090001';
const ACCOUNT_ID = '00000000-0000-4000-a000-000000090002';
const USER_ID = '00000000-0000-4000-a000-000000090003';
const DRIVE_ID = '00000000-0000-4000-a000-000000090004';

const goalsById = new Map<string, GoalRow>();
const eventsByGoal = new Map<string, Array<GoalEventInput & { fromState: string | null; toState: string | null }>>();
const driveFiles = new Map<string, string>();
const sessionState = new Map<string, { exists: boolean; health: 'ok' | 'failed' | 'missing'; error: string | null }>();
const queuedPrompts: Array<{ sessionId: string; key: string; text: string }> = [];
const sessionCreates: Array<{
  sessionId: string;
  agent?: string;
  harness?: string | null;
  harnessOptions?: Record<string, unknown> | null;
  parentSessionId?: string | null;
}> = [];
const notices: Array<{ goalId: string; kind: string; detail: string }> = [];
const heartbeats = new Map<string, { enabled: boolean; nextFireAt: Date | null; sessionId: string }>();
const reconciledSessions: string[] = [];

let nextCreateSessionError: { error: string; status?: number } | null = null;
let failNextPrompt = false;
let createSessionGate: Promise<void> | null = null;
let writeGoalTail: Promise<void> = Promise.resolve();

function makeProject(): ProjectRow {
  const now = new Date('2026-12-11T12:00:00.000Z');
  return {
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    name: 'synthetic-goals-workspace',
    repoUrl: 'https://example.test/synthetic.git',
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    status: 'active',
    metadata: { experimental: { goals: true, reminders: true } },
    lastOpenedAt: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as ProjectRow;
}

function makeGoal(overrides: Partial<GoalRow> = {}): GoalRow {
  const now = new Date('2026-12-11T12:00:00.000Z');
  const goalId = overrides.goalId ?? '00000000-0000-4000-a000-000000091001';
  const ownerId = overrides.ownerSessionId ?? '00000000-0000-4000-a000-000000092001';
  return {
    goalId,
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    revision: 1,
    generation: 1,
    title: 'Synthetic SLA summary',
    brief: '',
    state: 'draft',
    waitingOn: null,
    chaseAt: null,
    summary: '',
    pausedAt: null,
    pausedByUserId: null,
    stoppedAt: null,
    stoppedByUserId: null,
    blockedReason: 'setup',
    assignedUserId: USER_ID,
    createdByUserId: USER_ID,
    agent: 'worker',
    harness: null,
    harnessOptions: {},
    space: null,
    driveId: DRIVE_ID,
    folder: '/Users/synthetic/Goals/synthetic-sla-summary',
    boxFolder: '/drives/me/Goals/synthetic-sla-summary',
    slug: 'synthetic-sla-summary',
    ownerSessionId: ownerId,
    verifierSessionId: null,
    sessions: [{ id: ownerId, role: 'owner', since: now.toISOString() }],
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
    setup: {},
    provenance: 'api',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function recordEvent(goal: GoalRow, event: GoalEventInput, fromState: string | null, toState: string | null): boolean {
  const list = eventsByGoal.get(goal.goalId) ?? [];
  if (event.dedupeKey && list.some((e) => e.dedupeKey === event.dedupeKey)) return false;
  list.push({ ...event, fromState, toState });
  eventsByGoal.set(goal.goalId, list);
  return true;
}

const realStore = await import('./store');
mock.module('./store', () => ({
  ...realStore,
  getGoal: async (_projectId: string, goalId: string) => goalsById.get(goalId) ?? null,
  goalOfSession: async (sessionId: string) =>
    [...goalsById.values()].find((g) => g.ownerSessionId === sessionId || g.verifierSessionId === sessionId) ?? null,
  appendGoalEvent: async (goal: GoalRow, event: GoalEventInput) => recordEvent(goal, event, goal.state, goal.state),
  setGoalSetupKey: async (goalId: string, key: string, value: unknown) => {
    const row = goalsById.get(goalId);
    if (row) goalsById.set(goalId, { ...row, setup: { ...row.setup, [key]: value } });
  },
  installGoalHeartbeat: async (goalId: string, expected: string | null, next: string, nextWakeAt: Date | null) => {
    const row = goalsById.get(goalId);
    if (!row || row.heartbeatReminderId !== expected) return false;
    goalsById.set(goalId, { ...row, heartbeatReminderId: next, nextWakeAt });
    return true;
  },
  setGoalRuntimeFields: async (goalId: string, patch: Partial<GoalRow>) => {
    const row = goalsById.get(goalId);
    if (row) goalsById.set(goalId, { ...row, ...patch });
  },
  writeGoal: async (
    _projectId: string,
    goalId: string,
    decide: (row: GoalRow, now: Date) => Promise<Record<string, unknown>> | Record<string, unknown>,
    opts: { now?: Date } = {},
  ) => {
    let release!: () => void;
    const previous = writeGoalTail;
    writeGoalTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const row = goalsById.get(goalId);
      if (!row) throw new realStore.GoalError(404, 'goal_not_found', 'Goal not found.');
      const now = opts.now ?? new Date('2026-12-11T12:05:00.000Z');
      const decision = await decide(row, now);
      if ('unchanged' in decision) return { row, before: row, deduped: false, changed: false };
      const event = decision.event as GoalEventInput;
      const list = eventsByGoal.get(goalId) ?? [];
      if (event.dedupeKey && list.some((e) => e.dedupeKey === event.dedupeKey)) {
        return { row, before: row, deduped: true, changed: false };
      }
      const patch = decision.patch as Partial<GoalRow>;
      const updated: GoalRow = {
        ...row,
        ...patch,
        revision: decision.keepRevision ? row.revision : row.revision + 1,
        generation: decision.bumpGeneration ? row.generation + 1 : row.generation,
        updatedAt: now,
      };
      goalsById.set(goalId, updated);
      recordEvent(updated, event, row.state, updated.state);
      return { row: updated, before: row, deduped: false, changed: true };
    } finally {
      release();
    }
  },
}));

const realEffects = await import('./effects');
mock.module('./effects', () => ({
  ...realEffects,
  goalEffects: () => ({
    async createSession(input: {
      sessionId: string;
      agent?: string;
      harness?: string | null;
      harnessOptions?: Record<string, unknown> | null;
      parentSessionId?: string | null;
    }) {
      sessionCreates.push(input);
      if (createSessionGate) await createSessionGate;
      if (nextCreateSessionError) {
        const err = nextCreateSessionError;
        nextCreateSessionError = null;
        return err;
      }
      sessionState.set(input.sessionId, { exists: true, health: 'ok', error: null });
      return { sessionId: input.sessionId };
    },
    async queuePrompt(input: { sessionId: string; key: string; text: string }) {
      if (failNextPrompt) {
        failNextPrompt = false;
        return false;
      }
      queuedPrompts.push(input);
      return true;
    },
    async abortTurn() {},
  }),
  sessionExists: async (sessionId: string) => sessionState.get(sessionId)?.exists === true,
  sessionHealthDetail: async (sessionId: string) => {
    const s = sessionState.get(sessionId);
    return s ? { health: s.health, error: s.error } : { health: 'missing' as const, error: null };
  },
  sessionHealth: async (sessionId: string) => sessionState.get(sessionId)?.health ?? 'missing',
  createHeartbeat: async (input: { sessionId: string; enabled: boolean; now: Date }) => {
    const id = `reminder.test-${heartbeats.size + 1}`;
    const nextFireAt = input.enabled ? new Date(input.now.getTime() + 4 * 3600_000) : null;
    heartbeats.set(id, { enabled: input.enabled, nextFireAt, sessionId: input.sessionId });
    return { id, nextFireAt };
  },
  readHeartbeat: async (_projectId: string, id: string) => heartbeats.get(id) ?? null,
  setHeartbeatEnabled: async (_projectId: string, id: string, enabled: boolean, now: Date) => {
    const hb = heartbeats.get(id);
    if (!hb) return false;
    const nextFireAt = enabled ? new Date(now.getTime() + 4 * 3600_000) : null;
    heartbeats.set(id, { ...hb, enabled, nextFireAt });
    return nextFireAt;
  },
  deleteHeartbeat: async (_projectId: string, id: string) => {
    heartbeats.delete(id);
  },
}));

mock.module('./notify', () => ({
  notifyGoal: async (goal: { goalId: string }, kind: string, detail: string) => {
    notices.push({ goalId: goal.goalId, kind, detail });
  },
}));

const realDrives = await import('../../drives/service');
mock.module('../../drives/service', () => ({
  ...realDrives,
  getDrive: async (driveId: string) => ({ driveId, projectId: PROJECT_ID, accountId: ACCOUNT_ID }),
  reconcileSessionDrives: async (sessionId: string) => {
    reconciledSessions.push(sessionId);
  },
}));

const realVolumeOps = await import('../../memory/volume-ops');
mock.module('../../memory/volume-ops', () => ({
  ...realVolumeOps,
  volumeOps: () => ({
    available: () => true,
    stat: async (_drive: unknown, path: string) => (driveFiles.has(path) ? { type: 'file', size: driveFiles.get(path)!.length } : null),
    write: async (_drive: unknown, path: string, content: string) => {
      driveFiles.set(path, content);
    },
    read: async (_drive: unknown, path: string) => (driveFiles.has(path) ? { text: driveFiles.get(path)! } : null),
  }),
}));

const { finishGoalSetup, setCriteria, activateGoal, requestVerification, restartGoal } = await import('./service');
const { notifyGoalOwnerSessionFailed } = await import('./reconcile');

beforeEach(() => {
  goalsById.clear();
  eventsByGoal.clear();
  driveFiles.clear();
  sessionState.clear();
  queuedPrompts.length = 0;
  sessionCreates.length = 0;
  notices.length = 0;
  heartbeats.clear();
  reconciledSessions.length = 0;
  nextCreateSessionError = null;
  failNextPrompt = false;
  createSessionGate = null;
  writeGoalTail = Promise.resolve();
});

describe('Goal setup, Draft -> Active transition, and owner failure surfacing', () => {
  test('setup finishes cleanly, owner persists criteria, and Draft -> Active enables the heartbeat', async () => {
    const project = makeProject();
    const initial = makeGoal();
    goalsById.set(initial.goalId, initial);

    const ready = await finishGoalSetup(project, initial);
    expect(ready.state).toBe('draft');
    expect(reconciledSessions).toContain(initial.ownerSessionId!);
    expect(ready.blockedReason).toBeNull();
    expect(ready.heartbeatReminderId).toBeTruthy();
    expect(driveFiles.has(`${ready.folder}/GOAL.md`)).toBe(true);
    expect(driveFiles.has(`${ready.folder}/log.md`)).toBe(true);
    expect(queuedPrompts).toHaveLength(1);
    expect(eventsByGoal.get(ready.goalId)?.map((e) => e.kind)).toEqual(['setup_finished']);

    // Owner session sets done criteria while draft, then activates -> state becomes active with heartbeat on.
    const ownerActor = { kind: 'session' as const, sessionId: ready.ownerSessionId!, userId: USER_ID };
    const withCriteria = await setCriteria({ project, actor: ownerActor }, ready.goalId, {
      revision: ready.revision,
      criteria: ['5-line SLA summary written', 'P0/P1/P2 and 14-day refund rules verified'],
    });
    expect(withCriteria.criteria).toHaveLength(2);
    expect(withCriteria.criteriaRevision).toBe(1);
    expect(withCriteria.state).toBe('draft');

    const active = await activateGoal({ project, actor: ownerActor }, ready.goalId, {
      revision: withCriteria.revision,
      reason: 'Done criteria authored',
    });
    expect(active.state).toBe('active');
    expect(active.nextWakeAt).not.toBeNull();
    expect(heartbeats.get(active.heartbeatReminderId!)?.enabled).toBe(true);
    expect(eventsByGoal.get(ready.goalId)?.map((e) => e.kind)).toEqual(['setup_finished', 'criteria_changed', 'activated']);
  });

  test('setup failure during createSession records an explicit setup_failed event with the concrete error', async () => {
    const project = makeProject();
    const initial = makeGoal();
    goalsById.set(initial.goalId, initial);
    nextCreateSessionError = { error: 'sandbox provider quota exceeded', status: 503 };

    const stuck = await finishGoalSetup(project, initial);
    expect(stuck.blockedReason).toBe('setup');
    const events = eventsByGoal.get(initial.goalId) ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'setup_failed',
      message: 'Goal setup failed during session: sandbox provider quota exceeded',
      data: { step: 'session', error: 'sandbox provider quota exceeded' },
    });
  });

  test('finishGoalSetup starts the owner on the harness and options selected for the goal', async () => {
    const project = makeProject();
    const initial = makeGoal({
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
    });
    goalsById.set(initial.goalId, initial);

    await finishGoalSetup(project, initial);

    expect(sessionCreates).toEqual([
      expect.objectContaining({
        sessionId: initial.ownerSessionId,
        agent: 'worker',
        harness: 'hermes',
        harnessOptions: { approval_policy: 'accept-edits' },
      }),
    ]);
  });

  test('requestVerification starts the independent verifier on the goal harness and options', async () => {
    const project = makeProject();
    const initial = makeGoal({
      state: 'active',
      blockedReason: null,
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
      criteriaRevision: 1,
      criteria: [
        {
          id: 'c1',
          text: 'The SLA summary exists',
          reported_met: true,
          evidence: 'evidence/proof.md',
          verified: false,
        },
      ],
    });
    driveFiles.set(`${initial.folder}/evidence/proof.md`, '# Proof\n');
    goalsById.set(initial.goalId, initial);
    const ownerActor = { kind: 'session' as const, sessionId: initial.ownerSessionId!, userId: USER_ID };

    await requestVerification({ project, actor: ownerActor }, initial.goalId, { revision: initial.revision });

    const verifier = sessionCreates.find((input) => input.agent === 'worker');
    expect(verifier).toEqual(
      expect.objectContaining({
        harness: 'hermes',
        harnessOptions: { approval_policy: 'accept-edits' },
      }),
    );
    expect(reconciledSessions).toContain(verifier!.sessionId);
  });

  test('concurrent verification requests reserve the goal once and create one verifier', async () => {
    const project = makeProject();
    const initial = makeGoal({
      state: 'active',
      blockedReason: null,
      criteriaRevision: 1,
      criteria: [
        {
          id: 'c1',
          text: 'The SLA summary exists',
          reported_met: true,
          evidence: 'evidence/proof.md',
          verified: false,
        },
      ],
    });
    driveFiles.set(`${initial.folder}/evidence/proof.md`, '# Proof\n');
    goalsById.set(initial.goalId, initial);
    const ownerActor = { kind: 'session' as const, sessionId: initial.ownerSessionId!, userId: USER_ID };
    let release!: () => void;
    createSessionGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = requestVerification({ project, actor: ownerActor }, initial.goalId, { revision: initial.revision });
    const second = requestVerification({ project, actor: ownerActor }, initial.goalId, { revision: initial.revision });
    const resultsPromise = Promise.allSettled([first, second]);
    await Bun.sleep(10);
    release();
    const results = await resultsPromise;

    const wins = results.filter((r) => r.status === 'fulfilled');
    const conflicts = results.filter((r) => r.status === 'rejected');
    expect(wins).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect((conflicts[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: 'goal_conflict' });
    expect(sessionCreates).toHaveLength(1);
    const saved = goalsById.get(initial.goalId)!;
    expect(saved.state).toBe('verifying');
    expect(saved.verifierSessionId).toBe(sessionCreates[0]!.sessionId);
    expect(queuedPrompts).toHaveLength(1);
    expect(queuedPrompts[0]!.sessionId).toBe(saved.verifierSessionId!);
  });

  test('a verifier session creation failure returns the goal to active without a verifier', async () => {
    const project = makeProject();
    const initial = makeGoal({
      state: 'active',
      blockedReason: null,
      criteriaRevision: 1,
      criteria: [
        {
          id: 'c1',
          text: 'The SLA summary exists',
          reported_met: true,
          evidence: 'evidence/proof.md',
          verified: false,
        },
      ],
    });
    driveFiles.set(`${initial.folder}/evidence/proof.md`, '# Proof\n');
    goalsById.set(initial.goalId, initial);
    nextCreateSessionError = { error: 'quota exhausted', status: 503 };
    const ownerActor = { kind: 'session' as const, sessionId: initial.ownerSessionId!, userId: USER_ID };

    await expect(
      requestVerification({ project, actor: ownerActor }, initial.goalId, { revision: initial.revision }),
    ).rejects.toMatchObject({ status: 422, code: 'goal_invalid' });

    const saved = goalsById.get(initial.goalId)!;
    expect(saved.state).toBe('active');
    expect(saved.verifierSessionId).toBeNull();
    expect(saved.verificationAttempts).toBe(initial.verificationAttempts);
    expect(saved.verification).toBeNull();
    expect(saved.sessions).toEqual(initial.sessions);
    expect(queuedPrompts).toHaveLength(0);
  });

  test('restartGoal starts a replacement owner on the goal harness and options', async () => {
    const project = makeProject();
    const initial = makeGoal({
      state: 'stopped',
      blockedReason: null,
      harness: 'hermes',
      harnessOptions: { approval_policy: 'accept-edits' },
    });
    goalsById.set(initial.goalId, initial);
    const actor = { kind: 'user' as const, userId: USER_ID, isAdmin: false };

    await restartGoal({ project, actor }, initial.goalId, { revision: initial.revision });

    expect(sessionCreates).toEqual([
      expect.objectContaining({
        agent: 'worker',
        harness: 'hermes',
        harnessOptions: { approval_policy: 'accept-edits' },
      }),
    ]);
  });

  test('setup does not emit setup_finished when the owner session already failed; it blocks as owner_lost with the error', async () => {
    const project = makeProject();
    const initial = makeGoal();
    goalsById.set(initial.goalId, initial);
    sessionState.set(initial.ownerSessionId!, {
      exists: true,
      health: 'failed',
      error: 'The sandbox provider could not start this session.',
    });

    const result = await finishGoalSetup(project, initial);
    expect(result.blockedReason).toBe('owner_lost');
    const events = eventsByGoal.get(initial.goalId) ?? [];
    expect(events.map((e) => e.kind)).toEqual(['blocked']);
    expect(events[0]).toMatchObject({
      kind: 'blocked',
      message: 'The owner session failed: The sandbox provider could not start this session.',
      data: { reason: 'owner_lost', error: 'The sandbox provider could not start this session.' },
    });
  });

  test('notifyGoalOwnerSessionFailed immediately marks a Draft goal owner_lost with the session failure reason and notifies', async () => {
    const project = makeProject();
    const initial = makeGoal();
    goalsById.set(initial.goalId, initial);
    const ready = await finishGoalSetup(project, initial);
    expect(ready.state).toBe('draft');
    expect(ready.blockedReason).toBeNull();

    const changed = await notifyGoalOwnerSessionFailed(
      ready.ownerSessionId!,
      'prompt delivery dead-lettered: the session was not ready in time',
    );
    expect(changed).toBe(true);

    const after = goalsById.get(ready.goalId)!;
    expect(after.blockedReason).toBe('owner_lost');
    expect(after.state).toBe('draft');
    const blockedEvent = (eventsByGoal.get(ready.goalId) ?? []).find((e) => e.kind === 'blocked');
    expect(blockedEvent).toMatchObject({
      kind: 'blocked',
      message: 'The owner session failed: prompt delivery dead-lettered: the session was not ready in time',
      data: { reason: 'owner_lost', error: 'prompt delivery dead-lettered: the session was not ready in time' },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.detail).toContain('prompt delivery dead-lettered: the session was not ready in time');
  });
});
