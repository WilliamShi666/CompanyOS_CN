import { beforeEach, describe, expect, mock, test } from 'bun:test';

/**
 * The signup trial's web side (KRTX-5516): the first workspace's Checkout,
 * started before the workspace has a repository, and the return that sets
 * the workspace up once the trial pays. The SDK is the boundary: its calls
 * are recorded, nothing reaches a network.
 */
type Row = { account_id: string; project_id: string; workspace_id: string; state: string; metadata?: Record<string, unknown> };

const calls = {
  trial: [] as Array<{ accountId: string; successUrl: string; cancelUrl: string }>,
  trialWorkspace: [] as Array<{ name: string; successUrl: string; cancelUrl: string }>,
  setup: [] as string[],
  onboarded: [] as string[],
  assigned: [] as string[],
};
let trialResult: { status: 'checkout_created'; checkout_url: string } | { status: 'unavailable' } = { status: 'unavailable' };
let trialWorkspaceResult:
  | { status: 'checkout_created'; checkout_url: string; workspaceId: string; accountId: string }
  | { status: 'unavailable' } = { status: 'unavailable' };
let subscriptionStatus = 'no_subscription';
/** What each `listWorkspaces` call answers, in order; the last one repeats. */
let workspaceLists: Row[][] = [[]];
let listCalls = 0;
/** What each `setupWorkspace` call does, in order: resolve, or throw. */
let setupOutcomes: Array<'ok' | Error> = [];
/** Projects the server holds the onboarding stamp for. */
const stamped = new Set<string>();

const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  startSignupTrial: async (params: (typeof calls.trial)[number]) => {
    calls.trial.push(params);
    return trialResult;
  },
  startTrialWorkspace: async (params: (typeof calls.trialWorkspace)[number]) => {
    calls.trialWorkspace.push(params);
    return trialWorkspaceResult;
  },
  setupWorkspace: async (workspaceId: string) => {
    calls.setup.push(workspaceId);
    const outcome = setupOutcomes.shift() ?? 'ok';
    if (outcome instanceof Error) throw outcome;
    return { project_id: workspaceId };
  },
  syncSubscription: async () => ({ success: true }),
  getAccountState: async () => ({ subscription: { status: subscriptionStatus } }),
  // As the API does (KRTX-5732): the stamp is written once, and only the
  // request that wrote it is told `onboarding_completed_now: true`.
  setWorkspaceOnboardingComplete: async (projectId: string) => {
    calls.onboarded.push(projectId);
    const now = !stamped.has(projectId);
    stamped.add(projectId);
    return { project_id: projectId, onboarding_completed_now: now };
  },
  // As the SDK does: only active rows unless the caller asks for the rest.
  listWorkspaces: async (options: { includeInactive?: boolean } = {}) => {
    const rows = workspaceLists[Math.min(listCalls++, workspaceLists.length - 1)]!;
    return options.includeInactive ? rows : rows.filter((row) => row.state === 'active');
  },
}));

Object.assign(globalThis, {
  window: { location: { origin: 'https://app.example.test', assign: (url: string) => calls.assigned.push(url) } },
});

const { openFirstWorkspaceTrial, openSignupTrialCheckout, readySignupTrialWorkspace, waitForTrialStart } = await import('./signup-trial');

const FAST = { attempts: 4, intervalMs: 0 };
const row = (state: string, metadata: Record<string, unknown> = {}): Row => ({
  account_id: 'acc-1',
  project_id: 'w1',
  workspace_id: 'w1',
  state,
  metadata,
});
const ONBOARDED = { onboarding_completed_at: '2026-12-10T00:00:00Z' };

beforeEach(() => {
  for (const list of Object.values(calls)) list.length = 0;
  trialResult = { status: 'unavailable' };
  trialWorkspaceResult = { status: 'unavailable' };
  subscriptionStatus = 'no_subscription';
  workspaceLists = [[]];
  listCalls = 0;
  setupOutcomes = [];
  stamped.clear();
});

describe('openFirstWorkspaceTrial', () => {
  test('asks for the trial workspace with placeholder return URLs, then goes to its Checkout', async () => {
    trialWorkspaceResult = { status: 'checkout_created', checkout_url: 'https://checkout.example.test/t', workspaceId: 'w1', accountId: 'acc-1' };
    expect(await openFirstWorkspaceTrial('Rapid Lantern')).toBe(true);
    expect(calls.trialWorkspace).toEqual([{
      name: 'Rapid Lantern',
      successUrl: 'https://app.example.test/workspaces/{WORKSPACE_ID}?signup_trial={ACCOUNT_ID}',
      cancelUrl: 'https://app.example.test/workspaces/{WORKSPACE_ID}?signup_trial_canceled={ACCOUNT_ID}',
    }]);
    expect(calls.assigned).toEqual(['https://checkout.example.test/t']);
  });

  test('no trial for this person: false and no navigation, so the caller creates the usual way', async () => {
    expect(await openFirstWorkspaceTrial('Rapid Lantern')).toBe(false);
    expect(calls.assigned).toEqual([]);
  });
});

describe('openSignupTrialCheckout', () => {
  test('sends the person to the trial Checkout of a workspace, returning to it with the account named', async () => {
    trialResult = { status: 'checkout_created', checkout_url: 'https://checkout.example.test/t' };
    expect(await openSignupTrialCheckout('w1', 'acc-1')).toBe(true);
    expect(calls.trial).toEqual([{
      accountId: 'acc-1',
      successUrl: 'https://app.example.test/workspaces/w1?signup_trial=acc-1',
      cancelUrl: 'https://app.example.test/workspaces/w1?signup_trial_canceled=acc-1',
    }]);
    expect(calls.assigned).toEqual(['https://checkout.example.test/t']);
  });

  test('no trial for this workspace: false, no navigation', async () => {
    expect(await openSignupTrialCheckout('w1', 'acc-1')).toBe(false);
    expect(calls.assigned).toEqual([]);
  });
});

describe('readySignupTrialWorkspace', () => {
  test('a workspace with no repository yet is set up once, then stamped onboarded and returned', async () => {
    workspaceLists = [[row('setup_required')], [row('active')]];
    expect(await readySignupTrialWorkspace('acc-1', FAST)).toEqual({ projectId: 'w1', firstVisit: true });
    expect(calls.setup).toEqual(['w1']);
    expect(calls.onboarded).toEqual(['w1']);
  });

  test('the trial has not made it visible yet: waits for the row, then sets it up', async () => {
    workspaceLists = [[], [{ ...row('active'), account_id: 'other', project_id: 'w0', workspace_id: 'w0' }], [row('setup_required')], [row('active')]];
    expect(await readySignupTrialWorkspace('acc-1', { ...FAST, attempts: 6 })).toEqual({ projectId: 'w1', firstVisit: true });
    expect(calls.setup).toEqual(['w1']);
  });

  test('a failed setup (GitHub 500, timeout) is tried again', async () => {
    setupOutcomes = [new Error('GitHub /orgs/managed/repos failed (500)')];
    workspaceLists = [[row('setup_required')], [row('setup_required')], [row('active')]];
    expect(await readySignupTrialWorkspace('acc-1', FAST)).toEqual({ projectId: 'w1', firstVisit: true });
    expect(calls.setup).toEqual(['w1', 'w1']);
  });

  test('setup failing every time: null after setupTries, nothing stamped, so the page offers Try again', async () => {
    setupOutcomes = [new Error('a'), new Error('b'), new Error('c')];
    workspaceLists = [[row('setup_required')]];
    expect(await readySignupTrialWorkspace('acc-1', { ...FAST, attempts: 10, setupTries: 3 })).toBeNull();
    expect(calls.setup).toHaveLength(3);
    expect(calls.onboarded).toEqual([]);
  });

  test('a workspace an older create made is waited for until seeded, and is never set up again', async () => {
    workspaceLists = [[row('active', { git: { seed: { reason: 'pending' } } })], [row('active')]];
    expect(await readySignupTrialWorkspace('acc-1', FAST)).toEqual({ projectId: 'w1', firstVisit: true });
    expect(calls.setup).toEqual([]);
    expect(calls.onboarded).toEqual(['w1']);
  });

  test('an onboarded workspace (a reopened return) is not stamped again and is not a first visit', async () => {
    workspaceLists = [[row('active', ONBOARDED)]];
    expect(await readySignupTrialWorkspace('acc-1', FAST)).toEqual({ projectId: 'w1', firstVisit: false });
    expect(calls.onboarded).toEqual([]);
  });

  // Two Checkout returns at once (two tabs, two browsers): both read the
  // workspace unstamped, both ask the server to stamp it, and the server
  // names one winner. Only that one is the first visit.
  test('two returns at once on an unstamped workspace: one first visit', async () => {
    workspaceLists = [[row('active')]];
    const results = await Promise.all([readySignupTrialWorkspace('acc-1', FAST), readySignupTrialWorkspace('acc-1', FAST)]);
    expect(calls.onboarded).toEqual(['w1', 'w1']);
    expect(results.map((result) => result?.firstVisit).sort()).toEqual([false, true]);
  });

  test('no workspace for the account in time: null', async () => {
    expect(await readySignupTrialWorkspace('acc-1', FAST)).toBeNull();
    expect(calls.setup).toEqual([]);
  });
});

describe('waitForTrialStart', () => {
  test('true once the subscription is trialing; false when it never is', async () => {
    subscriptionStatus = 'trialing';
    expect(await waitForTrialStart('acc-1', { attempts: 2, intervalMs: 0 })).toBe(true);
    subscriptionStatus = 'no_subscription';
    expect(await waitForTrialStart('acc-1', { attempts: 2, intervalMs: 0 })).toBe(false);
  });
});
