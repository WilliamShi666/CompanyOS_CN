import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import type { Agent } from '@kortix/sdk/react';
import type { UiHostConfig } from '../../providers/ui-provider';

const windowObject = new Window({ url: 'http://localhost/', width: 1280, height: 800 });
const keys = [
  'window',
  'document',
  'navigator',
  'customElements',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
  'Event',
  'CustomEvent',
  'FocusEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  'Element',
  'Node',
  'HTMLElement',
  'HTMLInputElement',
  'MutationObserver',
  ...Object.getOwnPropertyNames(windowObject).filter((key) => /^[A-Z]/.test(key) && !(key in globalThis)),
] as const;
const originals = keys.map((key) => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
const overrides: Record<string, unknown> = {
  window: windowObject,
  document: windowObject.document,
  navigator: windowObject.navigator,
  getComputedStyle: windowObject.getComputedStyle.bind(windowObject),
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
};
for (const key of keys) {
  const value = key in overrides ? overrides[key] : Reflect.get(windowObject, key);
  if (value !== undefined) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
}

afterAll(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  windowObject.happyDOM.abort();
});

// Imported after happy-dom globals exist so Base UI popovers mount properly.
const { createRoot } = await import('react-dom/client');
const { IntlProvider, useLocale, useTranslations } = await import('use-intl');
const { defaultUiMessages } = await import('../../i18n');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { UiProvider } = await import('../../providers/ui-provider');
const { AgentSelector } = await import('./agent-selector');

const I18N_HOST = { useTranslations, useLocale };
const roots: Root[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
});

function wrap(node: ReactNode, config?: Partial<UiHostConfig>) {
  return (
    <IntlProvider locale="en" messages={defaultUiMessages as never} timeZone="UTC">
      <UiProvider i18n={I18N_HOST} config={config}>
        <TooltipProvider>{node}</TooltipProvider>
      </UiProvider>
    </IntlProvider>
  );
}

async function mount(node: ReactNode, config?: Partial<UiHostConfig>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(wrap(node, config)));
  return document.body;
}

async function until(done: () => boolean): Promise<boolean> {
  for (let hop = 0; hop < 50 && !done(); hop += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return done();
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new windowObject.Event('input', { bubbles: true }) as unknown as Event);
    input.dispatchEvent(new windowObject.Event('change', { bubbles: true }) as unknown as Event);
  });
}

function itemLabels(body: HTMLElement): string[] {
  return [...body.querySelectorAll('[data-slot="command-item"]')].map((item) => item.textContent?.trim() ?? '');
}

async function openPicker(body: HTMLElement): Promise<HTMLInputElement> {
  const trigger = body.querySelector<HTMLButtonElement>('[aria-label="Select agent"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger!.click());
  await until(() => body.querySelector('[data-slot="command-input"]') !== null);
  const input = body.querySelector<HTMLInputElement>('[data-slot="command-input"]');
  expect(input).not.toBeNull();
  return input!;
}

const agent = (name: string) => ({ name, mode: 'primary' }) as unknown as Agent;

describe('AgentSelector search', () => {
  test('matches the display label derived from an agent name', async () => {
    const body = await mount(
      createElement(AgentSelector, {
        agents: [agent('mykortix'), agent('session-reviewer')],
        selectedAgent: 'mykortix',
        onSelect: () => {},
      }),
    );
    const input = await openPicker(body);

    await type(input, 'my kortix');
    expect(itemLabels(body)).toEqual(['My Kortix']);

    await type(input, 'session reviewer');
    expect(itemLabels(body)).toEqual(['Session reviewer']);
  });

  test('matches a host-provided display label and keeps raw-name search', async () => {
    const body = await mount(
      createElement(AgentSelector, {
        agents: [agent('lumen-counsel'), agent('kortix')],
        selectedAgent: 'kortix',
        onSelect: () => {},
      }),
      { agentLabels: { 'lumen-counsel': '法律顾问' } },
    );
    const input = await openPicker(body);

    await type(input, '法律顾问');
    expect(itemLabels(body)).toEqual(['法律顾问']);

    await type(input, 'lumen');
    expect(itemLabels(body)).toEqual(['法律顾问']);
  });
});
