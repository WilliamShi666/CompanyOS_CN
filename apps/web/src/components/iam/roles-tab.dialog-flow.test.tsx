// Regression tests for BUG-06:
// 1. GroupAccessPanel probes account-scoped group actions without decorative
//    `resourceType: 'group'` (which caused `effective:batch` 400 Bad Request).
// 2. Enabling Enterprise demo refreshes account-state entitlements before
//    settling, and clicking `New role` on `/admin/roles` opens a real
//    `[role="dialog"]` containing an accessible `<form>` with visible inputs
//    that creates a custom role on submit.

import { afterEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import en from '../../../translations/en.json';

const win = new Window({ url: 'http://localhost:3000/workspaces/ws-synthetic/admin/roles' });
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLFormElement',
  'HTMLButtonElement',
  'Element',
  'Node',
  'MutationObserver',
  'Event',
  'InputEvent',
  'CustomEvent',
  'MouseEvent',
  'KeyboardEvent',
  'FocusEvent',
  'PointerEvent',
  'DOMRect',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'NodeFilter',
  'IntersectionObserver',
]) {
  if ((win as unknown as Record<string, unknown>)[key] !== undefined) {
    (globalThis as unknown as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
}
Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true });
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
if (!(globalThis as unknown as Record<string, unknown>).ResizeObserver) {
  (globalThis as unknown as Record<string, unknown>).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const { createRoot } = await import('react-dom/client');

let createdPayloads: Array<{ accountId: string; input: Record<string, unknown> }> = [];
let enterpriseDemoEnabled = false;

const realIam = await import('@/lib/iam-client');
mock.module('@/lib/iam-client', () => ({
  ...realIam,
  listRoles: async () => [
    {
      role_id: 'builtin:manager',
      key: 'manager',
      name: 'Manager',
      description: 'Workspace manager',
      resource_type: 'project',
      is_system: true,
      account_id: null,
    },
  ],
  getRolePermissions: async () => ({ actions: ['project.read'] }),
  getRoleUsage: async () => ({ policy_count: 0 }),
  listPermissions: async () => [
    {
      action: 'project.read',
      scope_type: 'project',
      area: 'workspace',
      level: 'view',
      implies: [],
      description: 'View workspace',
      delegable: true,
    },
  ],
  createRole: async (accountId: string, input: Record<string, unknown>) => {
    createdPayloads.push({ accountId, input });
    return {
      role_id: 'custom-role-1',
      key: input.key,
      name: input.name,
      description: input.description ?? null,
      resource_type: input.resourceType,
      is_system: false,
      account_id: accountId,
    };
  },
}));

const { RolesTab } = await import('./roles-tab');
const { useSetEnterpriseDemo } = await import('@kortix/sdk/react');

const mountedRoots: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(async () => {
  createdPayloads = [];
  enterpriseDemoEnabled = false;
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
  document.body.innerHTML = '';
});

describe('BUG-06 IAM group probes & /admin/roles New role dialog', () => {
  test('GroupAccessPanel probes account-scoped group actions without decorative resourceType: "group"', () => {
    const raw = readFileSync(join(import.meta.dir, 'group-access-panel.tsx'), 'utf8');
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).not.toMatch(/resourceType:\s*['"]group['"]/);
  });

  test('unlocking Enterprise demo refreshes rbac entitlement and clicking New role opens a real [role="dialog"] form that creates a role', async () => {
    const originalFetch = globalThis.fetch;
    const { configureKortix } = await import('@kortix/sdk');
    configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'synthetic-token' });
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/iam/enterprise-demo') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { enabled: boolean };
        enterpriseDemoEnabled = body.enabled;
        return new Response(JSON.stringify({ enabled: enterpriseDemoEnabled, state: enterpriseDemoEnabled ? 'demo' : 'off' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      let demoSettled = false;

      function Harness() {
        const accountState = useQuery({
          queryKey: ['account-state', 'state', { accountId: 'acc-synthetic' }],
          queryFn: async () => ({
            enterprise: { state: enterpriseDemoEnabled ? 'demo' : 'off' },
            tier: { entitlements: { rbac: enterpriseDemoEnabled } },
          }),
          staleTime: 120_000,
        });
        const setDemo = useSetEnterpriseDemo();
        const rbacEnabled = Boolean(accountState.data?.tier?.entitlements?.rbac);
        return (
          <div>
            <button
              type="button"
              data-testid="turn-on-demo"
              onClick={() =>
                setDemo.mutate(
                  { accountId: 'acc-synthetic', enabled: true },
                  {
                    onSuccess: () => {
                      demoSettled = true;
                    },
                  },
                )
              }
            >
              Turn on Enterprise demo
            </button>
            <RolesTab accountId="acc-synthetic" canManage rbacEnabled={rbacEnabled} />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mountedRoots.push({ root, container });

      await act(async () => {
        root.render(
          <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
            <QueryClientProvider client={qc}>
              <Harness />
            </QueryClientProvider>
          </NextIntlClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      // Before enabling Enterprise demo, New role is not rendered.
      expect(
        [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('New role')),
      ).toBe(false);

      // Enable Enterprise demo; once settled, rbac entitlement must already be active.
      const demoBtn = document.querySelector<HTMLButtonElement>('[data-testid="turn-on-demo"]');
      expect(demoBtn).not.toBeNull();
      await act(async () => {
        demoBtn!.click();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(demoSettled).toBe(true);

      const newRoleBtn = [...document.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('New role'),
      );
      expect(newRoleBtn).toBeDefined();
      expect(newRoleBtn?.getAttribute('type')).toBe('button');

      // Clicking New role opens a real [role="dialog"] with an accessible <form> and visible inputs.
      await act(async () => {
        newRoleBtn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute('data-state')).toBe('open');

      const form = dialog?.querySelector<HTMLFormElement>('form');
      expect(form).not.toBeNull();

      const nameInput = dialog?.querySelector<HTMLInputElement>('#role-name');
      const keyInput = dialog?.querySelector<HTMLInputElement>('#role-key');
      expect(nameInput).not.toBeNull();
      expect(keyInput).not.toBeNull();
      expect(nameInput?.disabled).toBe(false);
      expect(keyInput?.disabled).toBe(false);

      // Type a custom role name via React input setter and submit the form.
      const setNativeValue = Object.getOwnPropertyDescriptor(
        win.HTMLInputElement.prototype,
        'value',
      )?.set;
      await act(async () => {
        setNativeValue?.call(nameInput, 'Deploy operator');
        nameInput!.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        nameInput!.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
      });
      expect(keyInput?.value).toBe('deploy_operator');

      const submitBtn = dialog?.querySelector<HTMLButtonElement>('button[type="submit"]');
      expect(submitBtn).not.toBeNull();
      expect(submitBtn?.disabled).toBe(false);

      await act(async () => {
        form!.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event);
        await new Promise((r) => setTimeout(r, 50));
      });

      expect(createdPayloads).toEqual([
        {
          accountId: 'acc-synthetic',
          input: {
            key: 'deploy_operator',
            name: 'Deploy operator',
            description: undefined,
            resourceType: 'project',
            actions: [],
          },
        },
      ]);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
