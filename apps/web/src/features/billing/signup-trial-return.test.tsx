import { beforeEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

/**
 * The signup trial's Checkout return (KRTX-5516), driven through the mounted
 * watcher. Paid: "Setting up your workspace" over the page, then the
 * workspace opens on its first chat with the onboarding kickoff queued to send
 * (KRTX-5732); the marker stays until then, and a trial not there yet or a
 * failed setup shows Try again in place. Left: a workspace that exists opens
 * on its home with an offer toast and no kickoff; a first workspace with no
 * repository keeps the offer on screen. The trial helpers, SDK, toasts and
 * router are the boundary; the first-chat and prefill stores are real.
 */
type Toast = { title: string; options?: { actions?: Array<{ label: string; onClick: () => void }> } };

let search = new URLSearchParams();
let trialStarts: boolean[] = [];
let ready: Array<{ projectId: string; firstVisit: boolean } | null> = [];
let rows: Array<{ account_id: string; project_id: string; state?: string; metadata?: Record<string, unknown> }> = [];
/** The real readiness helper on the next returns, reading `rows` as the server. */
let realReady = false;
/** What every workspace list answers instead of `rows`: a read made before another tab's stamp. */
let staleRows: typeof rows | null = null;
const calls = {
  wait: [] as string[],
  ready: [] as string[],
  checkout: [] as Array<[string, string]>,
  onboarded: [] as string[],
  stripped: [] as string[],
  replaced: [] as string[],
  confetti: 0,
  toasts: [] as Array<Toast & { kind: string }>,
};
const toast = (kind: string) => (title: string, options?: Toast['options']) => void calls.toasts.push({ kind, title, options });

mock.module('next/navigation', () => ({
  useSearchParams: () => search,
  useParams: () => ({ id: 'w1' }),
  useRouter: () => ({ replace: (url: string) => void calls.replaced.push(url) }),
}));
mock.module('@/i18n/use-translations', () => ({ useTranslations: (ns: string) => (key: string) => `${ns}.${key}` }));
let signedOut = 0;
mock.module('@/features/providers/auth-provider', () => ({ useAuth: () => ({ signOut: async () => void (signedOut += 1) }) }));
mock.module('@/lib/confetti', () => ({ fireConfetti: () => void (calls.confetti += 1) }));
mock.module('@kortix/ui/toast', () => ({ infoToast: toast('info'), errorToast: toast('error'), successToast: toast('success') }));
mock.module('@kortix/ui/internal/billing/index', () => ({ invalidateAccountState: () => undefined }));
mock.module('@/features/billing/billing-return', () => ({
  refreshModelAvailability: async () => undefined,
  stripParam: (param: string) => {
    calls.stripped.push(param);
    search.delete(param);
  },
}));
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  // A copy, as a fetch answers: a later stamp does not change a read already made.
  listWorkspaces: async () => structuredClone(staleRows ?? rows),
  // As the server does: the stamp lands on the row once, for every later
  // read, and only the request that wrote it is told so (KRTX-5732).
  setWorkspaceOnboardingComplete: async (projectId: string) => {
    calls.onboarded.push(projectId);
    let now = false;
    for (const row of rows) {
      if (row.project_id !== projectId || row.metadata?.onboarding_completed_at) continue;
      row.metadata = { ...row.metadata, onboarding_completed_at: 'now' };
      now = true;
    }
    return { project_id: projectId, onboarding_completed_now: now };
  },
}));
const realTrial = { ...(await import('./signup-trial')) };
mock.module('./signup-trial', () => ({
  SIGNUP_TRIAL_PARAM: 'signup_trial',
  SIGNUP_TRIAL_CANCELED_PARAM: 'signup_trial_canceled',
  openSignupTrialCheckout: async (projectId: string, accountId: string) => {
    calls.checkout.push([projectId, accountId]);
    return true;
  },
  waitForTrialStart: async (accountId: string) => {
    calls.wait.push(accountId);
    return trialStarts.shift() ?? true;
  },
  readySignupTrialWorkspace: async (accountId: string) => {
    calls.ready.push(accountId);
    if (realReady) return realTrial.readySignupTrialWorkspace(accountId, { attempts: 1 });
    return ready.length ? ready.shift()! : { projectId: 'w1', firstVisit: true };
  },
}));

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { SignupTrialReturnWatcher } = await import('./signup-trial-return');
const { firstChatHref, useFirstChatStore } = await import('@kortix/ui/internal/stores/first-chat-store');
const { useComposerPrefillStore } = await import('@kortix/ui/internal/stores/composer-prefill-store');

/** The workspaces whose first chat is open, and the prompt queued for one. */
const firstChats = () => useFirstChatStore.getState().projectIds;
const queued = (projectId: string) => useComposerPrefillStore.getState().prefillByProject[projectId];
/** The onboarding kickoff, sent by the composer once a model can run it. */
const kickoff: { text: string; submit: 'when-ready' } = { text: 'firstChat.kickoff', submit: 'when-ready' };

async function mount() {
  let view: ReactTestRenderer | undefined;
  const client = new QueryClient();
  client.invalidateQueries = async () => undefined;
  await act(async () => {
    view = create(
      <QueryClientProvider client={client}>
        <SignupTrialReturnWatcher />
      </QueryClientProvider>,
    );
  });
  if (!view) throw new Error('watcher did not mount');
  return view;
}

/** The screen the watcher shows over the page, or null. */
const screenOf = (view: ReactTestRenderer) =>
  view.root.findAll((node) => node.props['data-slot'] === 'signup-trial-return')[0]?.props['data-screen'] ?? null;
const buttonLabeled = (view: ReactTestRenderer, label: string) =>
  view.root.findAll((node) => node.type === 'button' && JSON.stringify(node.props.children).includes(label))[0];

beforeEach(() => {
  search = new URLSearchParams({ signup_trial: 'acc-1' });
  trialStarts = [];
  ready = [];
  rows = [];
  realReady = false;
  staleRows = null;
  for (const list of [calls.wait, calls.ready, calls.checkout, calls.onboarded, calls.stripped, calls.replaced, calls.toasts]) list.length = 0;
  calls.confetti = 0;
  signedOut = 0;
  useFirstChatStore.setState(useFirstChatStore.getInitialState(), true);
  useComposerPrefillStore.setState({ prefillByProject: {} });
});

test('paid: confetti, the workspace is set up, the marker goes and the first chat opens with the kickoff queued', async () => {
  const view = await mount();
  expect(calls.confetti).toBe(1);
  expect(calls.wait).toEqual(['acc-1']);
  expect(calls.ready).toEqual(['acc-1']);
  // The first chat's address carries no marker, so the marker goes with it.
  expect(calls.replaced).toEqual([firstChatHref('w1')]);
  expect(firstChats()).toEqual(['w1']);
  expect(queued('w1')).toEqual(kickoff);
  expect(calls.toasts.map((t) => [t.kind, t.title])).toEqual([['success', 'signupTrial.startedTitle']]);
  expect(screenOf(view)).toBeNull();
});

test('a reopened paid return on an onboarded workspace opens its home and sends nothing', async () => {
  ready = [{ projectId: 'w1', firstVisit: false }];
  const view = await mount();
  expect(calls.stripped).toEqual(['signup_trial']);
  expect(calls.replaced).toEqual([]);
  expect(firstChats()).toEqual([]);
  expect(queued('w1')).toBeUndefined();
  expect(screenOf(view)).toBeNull();
});

test('the same paid return opened again, in a new tab: the onboarding starts once', async () => {
  realReady = true;
  rows = [{ account_id: 'acc-1', project_id: 'w1', state: 'active', metadata: {} }];
  const first = await mount();
  expect(queued('w1')).toEqual(kickoff);
  // The first chat's composer takes the kickoff; the tab closes.
  useComposerPrefillStore.getState().consume('w1');
  act(() => first.unmount());
  // A new tab: no first-chat state in its memory, the server row stamped.
  useFirstChatStore.setState(useFirstChatStore.getInitialState(), true);
  search = new URLSearchParams({ signup_trial: 'acc-1' });
  await mount();
  expect(calls.onboarded).toEqual(['w1']);
  expect(queued('w1')).toBeUndefined();
  expect(firstChats()).toEqual([]);
  expect(calls.replaced).toEqual([firstChatHref('w1')]);
});

// Two returns overlap (two tabs or browsers): both read the workspace before
// either stamped it. The server stamps once and names that request, so only
// one tab queues the kickoff.
test('two paid returns at once on an unstamped workspace: the onboarding starts once', async () => {
  realReady = true;
  rows = [{ account_id: 'acc-1', project_id: 'w1', state: 'active', metadata: {} }];
  staleRows = structuredClone(rows);
  const first = await mount();
  expect(queued('w1')).toEqual(kickoff);
  useComposerPrefillStore.getState().consume('w1');
  // The second tab: its own memory, and a read from before the first stamp.
  useFirstChatStore.setState(useFirstChatStore.getInitialState(), true);
  search = new URLSearchParams({ signup_trial: 'acc-1' });
  const second = await mount();
  expect(calls.onboarded).toEqual(['w1', 'w1']);
  expect(queued('w1')).toBeUndefined();
  expect(firstChats()).toEqual([]);
  expect(calls.replaced).toEqual([firstChatHref('w1')]);
  expect(calls.stripped).toEqual(['signup_trial']);
  act(() => {
    first.unmount();
    second.unmount();
  });
});

test('the trial is not on the server yet: Try again in place, marker kept; Try again finishes', async () => {
  trialStarts = [false, true];
  const view = await mount();
  expect(screenOf(view)).toBe('pending');
  expect(calls.ready).toEqual([]);
  expect(calls.replaced).toEqual([]);
  expect(firstChats()).toEqual([]);
  await act(async () => buttonLabeled(view, 'signupTrial.retryAction')!.props.onClick());
  expect(calls.ready).toEqual(['acc-1']);
  expect(calls.replaced).toEqual([firstChatHref('w1')]);
  expect(screenOf(view)).toBeNull();
});

test('setup failed: the failed screen with Try again, marker kept; Try again sets it up', async () => {
  ready = [null, { projectId: 'w1', firstVisit: true }];
  const view = await mount();
  expect(screenOf(view)).toBe('failed');
  expect(calls.replaced).toEqual([]);
  expect(queued('w1')).toBeUndefined();
  await act(async () => buttonLabeled(view, 'signupTrial.retryAction')!.props.onClick());
  expect(calls.ready).toEqual(['acc-1', 'acc-1']);
  // One queued kickoff, one first chat: the retry starts it once.
  expect(calls.replaced).toEqual([firstChatHref('w1')]);
  expect(firstChats()).toEqual(['w1']);
  expect(queued('w1')).toEqual(kickoff);
});

test("an older create holds the account's workspace under another id: that one opens", async () => {
  ready = [{ projectId: 'w2', firstVisit: true }];
  await mount();
  expect(calls.replaced).toEqual([firstChatHref('w2')]);
  expect(firstChats()).toEqual(['w2']);
  expect(queued('w2')).toEqual(kickoff);
  expect(queued('w1')).toBeUndefined();
});

test('left Checkout, first workspace with no repository: the offer stays on screen and starts the Checkout', async () => {
  search = new URLSearchParams({ signup_trial_canceled: 'acc-1' });
  const view = await mount();
  expect(calls.confetti).toBe(0);
  expect(calls.wait).toEqual([]);
  expect(screenOf(view)).toBe('offer');
  await act(async () => buttonLabeled(view, 'signupTrial.startAction')!.props.onClick());
  expect(calls.checkout).toEqual([['w1', 'acc-1']]);
  // No card, no workspace: the one other way off the screen is to sign out.
  await act(async () => buttonLabeled(view, 'text48f0d3d397d4')!.props.onClick());
  expect(signedOut).toBe(1);
});

test('left Checkout, the workspace exists: it opens onboarded, the marker goes, a toast offers the trial', async () => {
  search = new URLSearchParams({ signup_trial_canceled: 'acc-1' });
  rows = [{ account_id: 'acc-1', project_id: 'w1', metadata: {} }];
  const view = await mount();
  expect(calls.onboarded).toEqual(['w1']);
  expect(calls.stripped).toEqual(['signup_trial_canceled']);
  // No trial, no onboarding: it starts on the trial's own return, once.
  expect(firstChats()).toEqual([]);
  expect(queued('w1')).toBeUndefined();
  expect(screenOf(view)).toBeNull();
  const offer = calls.toasts.at(-1);
  expect(offer).toMatchObject({ kind: 'info', title: 'signupTrial.canceledTitle' });
  offer?.options?.actions?.[0]?.onClick();
  expect(calls.checkout).toEqual([['w1', 'acc-1']]);
});

test('no marker: nothing happens, and no onboarding chat starts', async () => {
  search = new URLSearchParams();
  const view = await mount();
  expect(calls.wait).toEqual([]);
  expect(calls.confetti).toBe(0);
  expect(screenOf(view)).toBeNull();
  expect(calls.replaced).toEqual([]);
  expect(firstChats()).toEqual([]);
  expect(queued('w1')).toBeUndefined();
});
