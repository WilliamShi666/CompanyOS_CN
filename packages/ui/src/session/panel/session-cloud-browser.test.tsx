import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { SessionBrowser, SessionBrowserStatus } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The Agent browser panel's control action (KRTX-5745), on the real component in a DOM:
 * Take control sits on the line above the live view that says who has control, never only in
 * the far header, at desktop and phone widths. It calls the existing takeover path, and the
 * line and the action follow the confirmed result: a failed release keeps Return control.
 */

const browserWindow = new Window({ url: 'http://localhost', width: 1440, height: 900 });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browserWindow, document: browserWindow.document, navigator: browserWindow.navigator,
  HTMLElement: browserWindow.HTMLElement, Element: browserWindow.Element, Node: browserWindow.Node,
  MouseEvent: browserWindow.MouseEvent, PointerEvent: browserWindow.PointerEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

const running = (over: Partial<SessionBrowser> = {}): SessionBrowser => ({
  kind: 'session', state: 'running', account: null, headful: true, country: null, proxy: 'auto',
  takeover: null, request: null, captcha: null, activity: null, ...over,
});
let status: SessionBrowserStatus = { enabled: true, browser: running() };
const mintLink = mock(async (_mode: string) => ({ url: 'https://live.example.test/view', expires_at: '2026-12-31T00:00:00.000Z' }));
const takeOver = mock(async () => ({ live_url: 'https://live.example.test/drive', expires_at: '2026-12-31T00:00:00.000Z', handoff_id: 'hnd_synthetic' }));
const release = mock(async (_handoffId: string | null): Promise<{ released: boolean }> => ({ released: true }));

const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useSessionBrowser: () => ({ data: status, isLoading: false }),
  useSessionBrowserLiveLink: () => ({ mutateAsync: mintLink, isPending: false }),
  useTakeOverSessionBrowser: () => ({ mutateAsync: takeOver, isPending: false }),
  useReleaseSessionBrowser: () => ({ mutateAsync: release, isPending: false }),
}));
mock.module('../../primitives/hint', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
const { SessionCloudBrowser } = await import('./session-cloud-browser');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { defaultUiMessages } = await import('../../i18n');

let host: HTMLDivElement;
let root: Root;

async function render(width: number) {
  browserWindow.happyDOM.setViewport({ width, height: 900 });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlTestProvider locale="en" messages={defaultUiMessages} onError={() => {}}>
        <TestUiHost viewerId="synthetic-user">
          <SessionCloudBrowser projectId="p-synthetic" projectSessionId="s-synthetic" onClose={() => {}} />
        </TestUiHost>
      </IntlTestProvider>,
    );
  });
}

const strip = () => {
  const el = host.querySelector('[data-slot="cloud-browser-activity"]');
  if (!el) throw new Error('no activity line');
  return el;
};
/** The one control action of the panel, wherever it is drawn. */
const actions = () =>
  [...host.querySelectorAll('button')].filter((b) => /^(Take control|Return control|Done)$/.test(b.textContent ?? ''));
const action = () => {
  const found = actions();
  expect(found).toHaveLength(1);
  const [button] = found;
  if (!button) throw new Error('no control action');
  return button;
};
const click = (el: HTMLElement) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

beforeEach(() => {
  status = { enabled: true, browser: running() };
  mintLink.mockClear();
  takeOver.mockClear();
  release.mockClear();
  release.mockImplementation(async () => ({ released: true }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

afterAll(() => {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

for (const [label, width] of [['desktop', 1440], ['phone', 390]] as const) {
  test(`${label} (${width}px): Take control sits on the line that says who has control, not only in the header`, async () => {
    await render(width);
    expect(strip().textContent).toContain('Kortix has control');
    const button = action();
    expect(strip().contains(button)).toBe(true);
    expect(button.disabled).toBe(false);
    // Reachable by keyboard: a real enabled button, in the tab order.
    expect(button.tabIndex).toBe(0);
  });
}

test('Take control calls the takeover path once; the line and the action then say this viewer has control', async () => {
  await render(1440);
  await click(action());
  expect(takeOver).toHaveBeenCalledTimes(1);
  expect(strip().textContent).toContain('You have control');
  const button = action();
  expect(button.textContent).toBe('Return control');
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(strip().contains(button)).toBe(true);
  expect(host.querySelector('[data-slot="cloud-browser-screen"]')?.getAttribute('data-control')).toBe('user');
});

test('a failed takeover keeps the agent line and Take control', async () => {
  takeOver.mockImplementationOnce(async () => {
    throw new Error('The browser is not running.');
  });
  await render(1440);
  await click(action());
  expect(strip().textContent).toContain('Kortix has control');
  expect(action().textContent).toBe('Take control');
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('The browser is not running.');
});

test('a failed release keeps Return control: the person still holds the browser', async () => {
  await render(1440);
  await click(action());
  release.mockImplementationOnce(async () => {
    throw new Error('Could not reach the browser.');
  });
  await click(action());
  expect(release).toHaveBeenCalledWith('hnd_synthetic');
  expect(strip().textContent).toContain('You have control');
  expect(action().textContent).toBe('Return control');
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Could not reach the browser.');
});

test('a release returns the panel to watching with Take control', async () => {
  await render(1440);
  await click(action());
  await click(action());
  expect(release).toHaveBeenCalledWith('hnd_synthetic');
  expect(strip().textContent).toContain('Kortix has control');
  expect(action().textContent).toBe('Take control');
  expect(mintLink).toHaveBeenLastCalledWith('view');
});

test('a takeover made while the previous release still mints its view link keeps control', async () => {
  await render(1440);
  await click(action());
  let resolveView: (link: { url: string; expires_at: string }) => void = () => {};
  mintLink.mockImplementationOnce(() => new Promise((resolve) => (resolveView = resolve)));
  await click(action());
  expect(action().textContent).toBe('Take control');
  await click(action());
  expect(strip().textContent).toContain('You have control');
  await act(async () => resolveView({ url: 'https://live.example.test/view-late', expires_at: '2026-12-31T00:00:00.000Z' }));
  expect(strip().textContent).toContain('You have control');
  expect(action().textContent).toBe('Return control');
});

test('someone else holds the browser: the line says so and Take control stays visible but disabled', async () => {
  status = { enabled: true, browser: running({ takeover: { active: true, instructions: null, expires_at: null }, activity: { kind: 'control', text: '', detail: null, at: '2026-12-13T00:00:00.000Z' } }) };
  await render(390);
  expect(strip().textContent).toContain('Someone else has control');
  expect(strip().contains(action())).toBe(true);
  expect(action().disabled).toBe(true);
});

test('the agent asks for the person: Take control on the asking line, then Done', async () => {
  const request = { id: 'hnd_request', reason: 'Sign in to the example site', requested_at: '2026-12-13T00:00:00.000Z', expires_at: '2026-12-13T00:30:00.000Z' };
  takeOver.mockImplementationOnce(async () => ({ live_url: 'https://live.example.test/handoff', expires_at: request.expires_at, handoff_id: request.id }));
  status = { enabled: true, browser: running({ request, takeover: { active: true, instructions: request.reason, expires_at: request.expires_at }, activity: { kind: 'waiting', text: '', detail: request.reason, at: request.requested_at } }) };
  await render(1440);
  expect(strip().textContent).toContain('Waiting for you: Sign in to the example site');
  await click(action());
  expect(takeOver).toHaveBeenCalledTimes(1);
  expect(action().textContent).toBe('Done');
  expect(strip().contains(action())).toBe(true);
});
