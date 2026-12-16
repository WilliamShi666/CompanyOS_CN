import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { ReviewItem } from './types';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
});
win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect(0, 0, 1200, 900);
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { ReviewCenter } = await import('./review-center');

const change = (n: number, risk: ReviewItem['risk'], extra: Record<string, unknown> = {}): ReviewItem =>
  ({
    id: `cr:cr-${n}`,
    kind: 'change',
    status: 'needs_you',
    risk,
    title: `Change ${n}`,
    summary: '',
    agent: '',
    project: 'Synthetic',
    createdAt: '2026-11-30T00:00:00Z',
    detail: {
      crId: `cr-${n}`,
      number: n,
      whatChanged: [],
      impact: '',
      verification: [],
      requestedChanges: [],
      advanced: { headRef: 'h', baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
      ...extra,
    },
  }) as unknown as ReviewItem;

async function mount(items: ReviewItem[], onMergeLowRisk?: (id: string) => Promise<void>) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlTestProvider>
        <TestUiHost>
          <ReviewCenter initialItems={items} onAct={() => undefined} onMergeLowRisk={onMergeLowRisk} />
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  return { host, root };
}

test('low-risk changes that merge cleanly lead the list under Low risk, with Merge all', async () => {
  const { host, root } = await mount(
    [
      change(1, 'medium', { ready: true, riskReasons: [{ code: 'runs_code', count: 2, paths: [] }] }),
      change(2, 'low', { ready: true, riskReasons: [] }),
      change(3, 'low', { ready: false, blocked: { code: 'conflict', count: 2 }, riskReasons: [] }),
    ],
    async () => undefined,
  );
  try {
    const section = host.querySelector('section[aria-label="Low risk"]');
    expect(section).not.toBeNull();
    // Only the clean low-risk change is in it; the conflicted one is not.
    expect(section!.textContent).toContain('Change 2');
    expect(section!.textContent).not.toContain('Change 3');
    expect(section!.textContent).toContain('Merge all');
    // A change row is its title alone: the why lives in the pane.
    expect(host.textContent).not.toContain('Changes code that runs');
    expect(host.textContent).not.toContain('Edits the same 2 files as a newer change');
  } finally {
    act(() => root.unmount());
  }
});

test('no Low risk section without a merge path or with no clean low-risk change', async () => {
  const a = await mount([change(2, 'low', { ready: true, riskReasons: [] })]);
  expect(a.host.querySelector('section[aria-label="Low risk"]')).toBeNull();
  act(() => a.root.unmount());
  const b = await mount([change(1, 'medium', { ready: true, riskReasons: [] })], async () => undefined);
  expect(b.host.querySelector('section[aria-label="Low risk"]')).toBeNull();
  act(() => b.root.unmount());
});

test('Merge all keeps a refused change in the list with its reason in plain words', async () => {
  const refusal = Object.assign(new Error('fatal: base moved, push rejected'), {
    status: 409,
    code: 'CR_HEAD_MOVED',
    data: { code: 'CR_HEAD_MOVED' },
  });
  const { host, root } = await mount(
    [change(2, 'low', { ready: true, riskReasons: [] }), change(4, 'low', { ready: true, riskReasons: [] })],
    async (id) => {
      if (id === 'cr:cr-4') throw refusal;
    },
  );
  try {
    const mergeAll = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Merge all');
    await act(async () => mergeAll!.click());
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Merge 2 changes');
    expect(confirm).toBeDefined();
    await act(async () => confirm!.click());
    expect(host.textContent).toContain('The agent updated this change after you opened it.');
    expect(host.textContent).not.toContain('fatal');
  } finally {
    act(() => root.unmount());
  }
});

test('a change row is its title alone, with no output icons and no status circle', async () => {
  const { host, root } = await mount([
    change(5, 'low', {
      riskReasons: [],
      whatChanged: [
        'people/plan.docx: Plan',
        'people/tasks.xlsx: Tracker',
        'decks/kickoff.pptx: Slides',
        'reports/q3.pdf: Summary',
        'scripts/build.py: Build script',
      ],
    }),
    change(6, 'low', { riskReasons: [], whatChanged: ['scripts/only.py: Code only'] }),
  ]);
  try {
    const row = (n: number) =>
      [...host.querySelectorAll('li')].find((li) => li.textContent?.includes(`Change ${n}`))!;
    // No second line: no session, seed or summary text under the title.
    expect(row(5).querySelector('.mt-0\\.5')).toBeNull();
    // No output icons and no status circle on a change row.
    expect(row(5).querySelector('svg[data-file-kind]')).toBeNull();
    expect(row(5).querySelector('[aria-label="Needs you"]')).toBeNull();
    expect(row(6).querySelector('[aria-label="Needs you"]')).toBeNull();
    // The time stays under it.
    expect(row(5).textContent).toMatch(/\d+[dhm]/);
    // The risk glyph sits close to the title: the row's gap is one step, not three.
    const inner = [row(5), ...row(5).querySelectorAll('*')].find((el) => el.className.toString().includes('py-1.5'))!;
    expect(inner.className).toContain('gap-1.5');
    expect(inner.className).not.toContain('gap-3');
  } finally {
    act(() => root.unmount());
  }
});
