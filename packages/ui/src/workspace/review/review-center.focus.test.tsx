import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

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
  HTMLInputElement: win.HTMLInputElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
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
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const { ProjectFilesProvider } = await import('../../files/project/context');
const { ReviewCenter } = await import('./review-center');

const changeItem = (id: string, number: number, title: string) => ({
  id,
  kind: 'change' as const,
  title,
  agent: 'pilot',
  status: 'needs_you' as const,
  createdAt: '2026-12-01T00:00:00Z',
  risk: 'low' as const,
  detail: {
    crId: undefined,
    number,
    whatChanged: [],
    verification: [],
    advanced: { headRef: 'kortix/demo', baseRef: 'main', headSha: 'abc', files: [] },
  },
});

async function mount(searchParams = '', deck?: { deckEnabled: boolean; defaultView: 'cards' | 'list' }) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const replaced: string[] = [];
  const router = { push() {}, prefetch() {}, back() {}, replace: (href: string) => void replaced.push(href) };
  const items = [changeItem('cr:one', 145, 'Make the onboarding plan'), changeItem('cr:two', 143, 'Make the risk register')];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <IntlTestProvider>
          <TestUiHost router={router} pathname="/review" searchParams={searchParams}>
            <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
              <ReviewCenter layout="focus" {...deck} initialItems={items as never} needsYouDeck={() => <div>Questions deck</div>} sessionAsks={[]} />
            </ProjectFilesProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return { host, root, replaced };
}

test('the Review page opens the first item, with the view in the breadcrumb and no tabs', async () => {
  const { host, root, replaced } = await mount();
  try {
    expect(replaced.at(-1)).toBe('/review?id=cr%3Aone');
    const crumb = host.querySelector('[data-testid="pane-crumb"]')!;
    expect(crumb.textContent).toContain('Review');
    expect(crumb.querySelector('[data-testid="review-view-menu"]')?.textContent).toBe('Needs you');
    expect(crumb.textContent).toContain('#145');
    expect(host.querySelectorAll('[role="tab"]').length).toBe(0);
    // An item is always open: no back or close control.
    expect(host.querySelector('header button[aria-label="Back"]')).toBeNull();
    expect(host.querySelector('header button[aria-label="Close"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

test('a linked item the list holds stays open', async () => {
  const { host, root, replaced } = await mount('id=cr%3Atwo');
  try {
    expect(replaced.length).toBe(0);
    expect(host.querySelector('[data-testid="pane-crumb"]')?.textContent).toContain('#143');
  } finally {
    act(() => root.unmount());
  }
});

test('→ and the pill’s › open the next item; ← and ‹ the one before', async () => {
  const { host, root, replaced } = await mount('id=cr%3Aone');
  try {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(replaced.at(-1)).toBe('/review?id=cr%3Atwo');
    const prev = host.querySelector('[data-testid="pill-prev"]') as HTMLButtonElement;
    const next = host.querySelector('[data-testid="pill-next"]') as HTMLButtonElement;
    expect(prev.getAttribute('aria-keyshortcuts')).toBe('ArrowLeft');
    expect(next.getAttribute('aria-keyshortcuts')).toBe('ArrowRight');
  } finally {
    act(() => root.unmount());
  }
});

test('Review cards on the Review page: Needs you opens on the deck, and the bar switches to the list', async () => {
  window.localStorage.removeItem('kortix.review.view');
  const { host, root, replaced } = await mount('', { deckEnabled: true, defaultView: 'cards' });
  try {
    // No item opens by itself: the deck holds the page.
    expect(replaced.length).toBe(0);
    expect(host.querySelector('[data-testid="review-swipe-card"]')?.textContent).toContain('Make the onboarding plan');
    const toggle = host.querySelector('[data-testid="review-view-toggle"]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-label')).toBe('Show as list');
    await act(async () => toggle.click());
    // The list opens its first item again, and the choice is kept.
    expect(replaced.at(-1)).toBe('/review?id=cr%3Aone');
    expect(window.localStorage.getItem('kortix.review.view')).toBe('list');
  } finally {
    act(() => root.unmount());
    window.localStorage.removeItem('kortix.review.view');
  }
});

test('Review cards off: the bar offers no cards toggle', async () => {
  const { host, root } = await mount();
  try {
    expect(host.querySelector('[data-testid="review-view-toggle"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});
