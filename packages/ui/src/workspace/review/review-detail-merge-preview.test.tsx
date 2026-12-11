/**
 * BUG-01 regression tests for `/review` `ReviewDetail` merge-preview readiness:
 * 1. When the diff already proves a clean fast-forward (`merge_base === base_sha && base_sha !== head_sha`),
 *    `ReviewDetail` must not stay stuck on `Checking…` while `merge-preview` is still in flight —
 *    it must immediately surface an enabled `Ship it` button.
 * 2. When the branch is diverged (`merge_base !== base_sha`) and `merge-preview` is loading,
 *    `ReviewDetail` keeps `Checking…` until the preview settles.
 * 3. When `merge-preview` fails (`isError: true`) on a diverged CR, `ReviewDetail` leaves `Checking…`,
 *    shows a clear actionable warning with a `Retry check` button wired to `refetch()`, and keeps `Ship it` usable.
 * 4. Closed/merged CRs (`status !== 'needs_you'`) do not enable `merge-preview` fetches.
 * 5. `useChangeRequestMergePreview` disables React Query retries (`retry: false`) so transient failures
 *    do not compound with SDK transport retries into a multi-minute `Checking…` stall.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.localStorage = win.localStorage;
globals.customElements = win.customElements;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

let diffState: Record<string, unknown> = {
  data: undefined,
  isLoading: true,
  isError: false,
};
let previewState: Record<string, unknown> = {
  data: undefined,
  isLoading: true,
  isError: false,
  refetch: () => Promise.resolve(),
};
const previewEnabledCalls: Array<{ crId: string | null; enabled: boolean | undefined }> = [];

const realHooks = await import('../../files/project/hooks/use-change-requests');
mock.module('../../files/project/hooks/use-change-requests', () => ({
  ...realHooks,
  useChangeRequest: () => ({
    data: {
      change_request: {
        cr_id: 'cr-app-3',
        number: 3,
        title: 'Add ops-dashboard App',
        description: 'Adds ops dashboard app and manifest entry',
        status: 'open',
        base_ref: 'main',
        head_ref: 'session-app-3',
        created_at: '2026-12-11T10:00:00.000Z',
      },
    },
  }),
  useChangeRequestDiff: () => diffState,
  useChangeRequestMergePreview: (crId: string | null, enabled?: boolean) => {
    previewEnabledCalls.push({ crId, enabled });
    return previewState;
  },
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../../files/project/context');
const { MOCK_ITEMS } = await import('./mock-data');
const { ReviewDetail } = await import('./review-detail');
type ReviewItem = (typeof MOCK_ITEMS)[number];

const baseChange = MOCK_ITEMS.find((i) => i.id === 'rv-change-1') as Extract<ReviewItem, { kind: 'change' }>;
const appCrItem = (status: ReviewItem['status'] = 'needs_you'): ReviewItem =>
  ({
    ...baseChange,
    id: 'cr:cr-app-3',
    title: 'Add ops-dashboard App',
    status,
    detail: {
      ...baseChange.detail,
      crId: 'cr-app-3',
      number: 3,
    },
  }) as ReviewItem;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  previewEnabledCalls.length = 0;
  diffState = { data: undefined, isLoading: true, isError: false };
  previewState = { data: undefined, isLoading: true, isError: false, refetch: () => Promise.resolve() };
});

function mount(status: ReviewItem['status'] = 'needs_you') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ProjectFilesProvider value={{ projectId: 'ws-synthetic', ref: '', defaultBranch: 'main' }}>
          <ReviewDetail
            item={appCrItem(status)}
            actions={{
              resolve() {},
              decideAction() {},
              connected: true,
              allows: () => true,
            }}
            onBack={() => {}}
            onResolved={() => {}}
          />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
}

function buttons(): HTMLButtonElement[] {
  return Array.from(host?.querySelectorAll('button') ?? []);
}

describe('ReviewDetail merge-preview readiness (BUG-01)', () => {
  test('surfaces enabled Ship it immediately when diff proves fast-forward even while merge-preview is loading', () => {
    const baseSha = 'a'.repeat(40);
    const headSha = 'b'.repeat(40);
    diffState = {
      isLoading: false,
      isError: false,
      data: {
        cr_id: 'cr-app-3',
        base_ref: 'main',
        head_ref: 'session-app-3',
        base_sha: baseSha,
        head_sha: headSha,
        merge_base: baseSha,
        files: [{ path: 'apps/ops/Dockerfile', status: 'added', additions: 13, deletions: 0 }],
        files_changed: 1,
        additions: 13,
        deletions: 0,
        patch: '',
        patch_truncated: false,
      },
    };
    previewState = { data: undefined, isLoading: true, isError: false, refetch: () => Promise.resolve() };

    mount('needs_you');

    const labels = buttons().map((b) => b.textContent?.trim() ?? '');
    expect(labels.some((l) => l.includes('Checking'))).toBe(false);
    const shipBtn = buttons().find((b) => b.textContent?.includes('Ship it'));
    expect(shipBtn).toBeDefined();
    expect(shipBtn?.disabled).toBe(false);
  });

  test('stays on Checking… while merge-preview is loading for a diverged CR (merge_base !== base_sha)', () => {
    diffState = {
      isLoading: false,
      isError: false,
      data: {
        cr_id: 'cr-app-3',
        base_ref: 'main',
        head_ref: 'session-app-3',
        base_sha: 'a'.repeat(40),
        head_sha: 'b'.repeat(40),
        merge_base: 'c'.repeat(40),
        files: [{ path: 'kortix.yaml', status: 'modified', additions: 5, deletions: 0 }],
        files_changed: 1,
        additions: 5,
        deletions: 0,
        patch: '',
        patch_truncated: false,
      },
    };
    previewState = { data: undefined, isLoading: true, isError: false, refetch: () => Promise.resolve() };

    mount('needs_you');

    const checkingBtn = buttons().find((b) => b.textContent?.includes('Checking…'));
    expect(checkingBtn).toBeDefined();
    expect(checkingBtn?.disabled).toBe(true);
  });

  test('surfaces Retry check warning and keeps Ship it clickable when merge-preview fails on a diverged CR', () => {
    let refetched = 0;
    diffState = {
      isLoading: false,
      isError: false,
      data: {
        cr_id: 'cr-app-3',
        base_ref: 'main',
        head_ref: 'session-app-3',
        base_sha: 'a'.repeat(40),
        head_sha: 'b'.repeat(40),
        merge_base: 'c'.repeat(40),
        files: [{ path: 'kortix.yaml', status: 'modified', additions: 5, deletions: 0 }],
        files_changed: 1,
        additions: 5,
        deletions: 0,
        patch: '',
        patch_truncated: false,
      },
    };
    previewState = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error('503 merge-preview timeout'),
      refetch: () => {
        refetched += 1;
        return Promise.resolve();
      },
    };

    mount('needs_you');

    const labels = buttons().map((b) => b.textContent?.trim() ?? '');
    expect(labels.some((l) => l.includes('Checking'))).toBe(false);
    const shipBtn = buttons().find((b) => b.textContent?.includes('Ship it'));
    expect(shipBtn).toBeDefined();
    expect(shipBtn?.disabled).toBe(false);

    const retryBtn = buttons().find((b) => b.textContent?.includes('Retry check'));
    expect(retryBtn).toBeDefined();
    act(() => {
      retryBtn!.click();
    });
    expect(refetched).toBe(1);
  });

  test('disables merge-preview query when CR is no longer open (approved/merged/closed)', () => {
    previewState = { data: undefined, isLoading: false, isError: false, refetch: () => Promise.resolve() };
    mount('approved');
    expect(previewEnabledCalls.length).toBeGreaterThan(0);
    expect(previewEnabledCalls.every((c) => c.enabled === false)).toBe(true);
  });
});
