import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { SessionAsk } from '@kortix/sdk';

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
const { qk } = await import('@kortix/sdk/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { renderToStaticMarkup } = await import('react-dom/server');
const { GrantRequestsSection } = await import('../../access/grant-requests/grant-requests-section');
const { ReviewCenter } = await import('./review-center');
const ask: SessionAsk = {
  id: 'question:synthetic',
  kind: 'question',
  session_id: 'synthetic-session',
  surface_session_id: 'synthetic-session',
  session_title: 'Test session',
  request_id: 'synthetic-request',
  title: 'Which report should I prepare?',
  asked_at: '2026-11-12T00:00:00Z',
  expires_at: null,
};

test('an open question sits in the Questions tab, not in Needs you', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let selected = '';
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter
              initialItems={[]}
              sessionAsks={[ask]}
              onSelectAsk={(id) => {
                selected = id;
              }}
              needsYouDeck={() => <div>1 waits on you</div>}
            />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    // Needs you holds review items only.
    expect(host.querySelectorAll('[data-testid="review-ask-row"]').length).toBe(0);
    const tab = [...host.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.startsWith('Questions'));
    expect(tab?.textContent).toContain('1');
    await act(async () => {
      tab!.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }));
      (tab as HTMLButtonElement).click();
    });
    const rows = host.querySelectorAll('[data-testid="review-ask-row"]');
    expect(rows.length).toBe(1);
    expect(rows[0]?.textContent).toContain(ask.title);
    await act(async () => (rows[0] as HTMLButtonElement).click());
    expect(selected).toBe(ask.id);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('open asks do not hide pagination for review items', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let loaded = false;
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter
              initialItems={[]}
              sessionAsks={[ask]}
              loadMore={{
                onLoadMore: () => {
                  loaded = true;
                },
                isLoading: false,
                isError: false,
              }}
            />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    const loadMore = Array.from(host.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Load more'),
    );
    expect(!!loadMore).toBe(true);
    await act(async () => loadMore?.click());
    expect(loaded).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('the session filter counts questions without review items', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter initialItems={[]} sessionAsks={[ask]} />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    await act(async () =>
      (host.querySelector('button[aria-label="Filter"]') as HTMLButtonElement)?.click(),
    );
    const session = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === 'Session',
    );
    expect(!!session).toBe(true);
    await act(async () => {
      session?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const options = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
    expect(
      options.find((option) => option.textContent?.includes('All sessions'))?.textContent,
    ).toContain('1');
    expect(
      options.find((option) => option.textContent?.includes('Test session'))?.textContent,
    ).toContain('1');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("a person's access request, which no session carries, shows at the top of Needs you", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter initialItems={[]} sessionAsks={[]} needsYouRequests={<div data-testid="access-requests">1 access request</div>} />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    expect(host.querySelector('[data-testid="access-requests"]')?.textContent).toBe('1 access request');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

function renderRequests(viewerId: string) {
  const client = new QueryClient();
  client.setQueryData(qk.project.grantRequests('workspace'), {
    requests: [{
      request_id: 'request',
      requester_type: 'user',
      requester_user_id: 'alice',
      resource_type: 'app',
      resource_id: 'sales',
      status: 'open',
      asked_at: new Date().toISOString(),
      session_id: null,
    }],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlTestProvider>
        <TestUiHost viewerId={viewerId}>
          <GrantRequestsSection workspaceId="workspace" sessionlessOnly />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>,
  );
}

test('Review shows the requester a waiting status and a different reviewer the decision controls', () => {
  const own = renderRequests('alice');
  expect(own).toContain('You · App sales');
  expect(own).toContain('Waiting for a decision');
  expect(own).not.toContain('<button');
  const other = renderRequests('bob');
  expect(other).toContain('Approve');
  expect(other).toContain('Deny');
});
