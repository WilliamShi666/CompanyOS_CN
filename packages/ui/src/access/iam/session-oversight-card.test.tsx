/**
 * SessionOversightCard toggle, confirmation, persistence, and error handling
 * across English and Chinese locales.
 *
 * Uses `createRoot` on happy-dom (same setup as `primitives/switch.test.tsx`)
 * and exercises the real `Switch` + `ConfirmDialog` + React Query flow.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

type OversightResponse = { enabled: boolean; can_change: boolean };

let getImpl: (accountId: string) => Promise<OversightResponse>;
let setImpl: (accountId: string, enabled: boolean) => Promise<{ enabled: boolean }>;

const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getSessionOversight: (accountId: string) => getImpl(accountId),
  setSessionOversight: (accountId: string, enabled: boolean) => setImpl(accountId, enabled),
}));

const { LazyMotion, MotionGlobalConfig, domMax } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { UiProvider } = await import('../../providers/ui-provider');
const { SessionOversightCard, sessionOversightQueryKey } = await import('./session-oversight-card');

const zhWebMessages = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../../apps/web/translations/zh.json', import.meta.url)), 'utf8'),
) as { sessionOversight: Record<string, string>; common: { cancel: string; confirm: string } };

const roots: Root[] = [];

beforeEach(() => {
  getImpl = async () => ({ enabled: false, can_change: true });
  setImpl = async (_accountId, enabled) => ({ enabled });
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  win.document.body.innerHTML = '';
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mountCard(opts: { accountId?: string; locale?: 'en' | 'zh' } = {}) {
  const accountId = opts.accountId ?? 'acct-synthetic-1';
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const root = createRoot(host as unknown as Container);
  roots.push(root);

  const tree =
    opts.locale === 'zh' ? (
      <UiProvider
        i18n={{ locale: 'zh', messages: { sessionOversight: zhWebMessages.sessionOversight } }}
        strings={{ cancel: zhWebMessages.common.cancel, confirm: zhWebMessages.common.confirm }}
      >
        <SessionOversightCard accountId={accountId} />
      </UiProvider>
    ) : (
      <LazyMotion features={domMax}>
        <SessionOversightCard accountId={accountId} />
      </LazyMotion>
    );

  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
  });

  return { host, queryClient, accountId };
}

describe('SessionOversightCard', () => {
  test('does not flash owner-only copy while the status query is loading', async () => {
    const pending = deferred<OversightResponse>();
    getImpl = () => pending.promise;

    const { host } = await mountCard();
    expect(host.textContent).toContain('Admins can open private sessions, channels and folders');
    expect(host.textContent).not.toContain('Only an owner can change this.');

    pending.resolve({ enabled: false, can_change: true });
    await flush();
    const sw = win.document.querySelector('button[role="switch"]') as unknown as HTMLButtonElement | null;
    expect(sw).not.toBeNull();
    expect(sw!.disabled).toBe(false);
    expect(host.textContent).not.toContain('Only an owner can change this.');
  });

  test('non-owner sees owner-only description and a disabled switch', async () => {
    getImpl = async () => ({ enabled: false, can_change: false });

    const { host } = await mountCard();
    await flush();

    const sw = win.document.querySelector('button[role="switch"]') as unknown as HTMLButtonElement | null;
    expect(sw).not.toBeNull();
    expect(sw!.disabled).toBe(true);
    expect(host.textContent).toContain('Only an owner can change this.');
  });

  test('confirming enable immediately persists and flips the switch before background refetch settles (English)', async () => {
    let getCalls = 0;
    const refetchGate = deferred<OversightResponse>();
    const patchCalls: Array<{ accountId: string; enabled: boolean }> = [];

    getImpl = () => {
      getCalls += 1;
      if (getCalls === 1) return Promise.resolve({ enabled: false, can_change: true });
      return refetchGate.promise;
    };
    setImpl = async (accountId, enabled) => {
      patchCalls.push({ accountId, enabled });
      return { enabled };
    };

    const { queryClient, accountId } = await mountCard({ locale: 'en' });
    await flush();

    const sw = win.document.querySelector('button[role="switch"]') as unknown as HTMLButtonElement;
    expect(sw.getAttribute('aria-checked')).toBe('false');

    // Clicking the switch opens the confirmation dialog and does not flip optimistically.
    await act(async () => {
      sw.click();
    });
    await flush();
    const dialog = win.document.querySelector('[data-slot="alert-dialog-content"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Let admins open private work?');
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(patchCalls).toEqual([]);

    // Confirming persists the setting and immediately updates both the switch and the query cache,
    // even while the background GET invalidation refetch is still pending.
    const turnOn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Turn on'),
    ) as unknown as HTMLButtonElement | undefined;
    expect(turnOn).toBeDefined();

    await act(async () => {
      turnOn!.click();
    });
    await flush();

    expect(patchCalls).toEqual([{ accountId, enabled: true }]);
    expect(win.document.querySelector('[data-slot="alert-dialog-content"]')).toBeNull();
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.getAttribute('data-state')).toBe('checked');
    expect(queryClient.getQueryData(sessionOversightQueryKey(accountId))).toEqual({
      enabled: true,
      can_change: true,
    });

    refetchGate.resolve({ enabled: true, can_change: true });
    await flush();
  });

  test('enabling and disabling works end-to-end in Chinese locale', async () => {
    let serverEnabled = false;
    const patchCalls: boolean[] = [];

    getImpl = async () => ({ enabled: serverEnabled, can_change: true });
    setImpl = async (_accountId, enabled) => {
      patchCalls.push(enabled);
      serverEnabled = enabled;
      return { enabled };
    };

    const { host } = await mountCard({ locale: 'zh' });
    await flush();

    expect(host.textContent).toContain(zhWebMessages.sessionOversight.label);
    const sw = win.document.querySelector('button[role="switch"]') as unknown as HTMLButtonElement;
    expect(sw.getAttribute('aria-checked')).toBe('false');

    // Enable in Chinese
    await act(async () => {
      sw.click();
    });
    await flush();
    const enableDialog = win.document.querySelector('[data-slot="alert-dialog-content"]');
    expect(enableDialog).not.toBeNull();
    expect(enableDialog!.textContent).toContain(zhWebMessages.sessionOversight.enableTitle);
    const confirmOn = Array.from(enableDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === zhWebMessages.sessionOversight.enableConfirm,
    ) as unknown as HTMLButtonElement | undefined;
    expect(confirmOn).toBeDefined();

    await act(async () => {
      confirmOn!.click();
    });
    await flush();
    expect(patchCalls).toEqual([true]);
    expect(sw.getAttribute('aria-checked')).toBe('true');

    // Disable in Chinese
    await act(async () => {
      sw.click();
    });
    await flush();
    const disableDialog = win.document.querySelector('[data-slot="alert-dialog-content"]');
    expect(disableDialog).not.toBeNull();
    expect(disableDialog!.textContent).toContain(zhWebMessages.sessionOversight.disableTitle);
    const confirmOff = Array.from(disableDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === zhWebMessages.sessionOversight.disableConfirm,
    ) as unknown as HTMLButtonElement | undefined;
    expect(confirmOff).toBeDefined();

    await act(async () => {
      confirmOff!.click();
    });
    await flush();
    expect(patchCalls).toEqual([true, false]);
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  test('failed mutation keeps the dialog open with an inline alert and leaves the switch unchanged', async () => {
    setImpl = async () => {
      throw new Error('Only an account owner can change who can open every session.');
    };

    await mountCard();
    await flush();

    const sw = win.document.querySelector('button[role="switch"]') as unknown as HTMLButtonElement;
    await act(async () => {
      sw.click();
    });
    await flush();

    const dialog = win.document.querySelector('[data-slot="alert-dialog-content"]')!;
    const turnOn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Turn on'),
    ) as unknown as HTMLButtonElement;

    await act(async () => {
      turnOn.click();
    });
    await flush();

    const alert = win.document.querySelector('[data-slot="alert-dialog-content"] [role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('Only an account owner can change who can open every session.');
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });
});
