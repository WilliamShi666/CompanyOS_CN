import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query';

const win = new Window({ url: 'https://example.test/' });
for (const key of ['window', 'document', 'navigator', 'MutationObserver', 'getComputedStyle']) {
  const value: unknown = Reflect.get(win, key);
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value,
    configurable: true,
  });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
notifyManager.setScheduler(queueMicrotask);

/**
 * The agent's Kortix rules are read-only where only its YAML block writes
 * them (Drive-style access, AD41): its own set written inline (`@<agent>`),
 * and, with `path_access` on, a first own set (the access route answers 409).
 * Another agent's `@<agent>` set is never this agent's set. The SDK reads are
 * the boundary; synthetic data only.
 */

const PROJECT = 'synthetic-project';
const ACCOUNT = 'synthetic-account';

const state = {
  cell: { slug: 'kortix', name: 'Kortix', built_in: true, policy_sets: ['@worker', '@sales', 'triage'], policy_set: '@worker' as string | null },
  pathAccess: false,
};
const defaults = { ...state, cell: { ...state.cell } };

const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getProject: async () => ({ project_id: PROJECT, account_id: ACCOUNT, experimental: { path_access: state.pathAccess } }),
  getProjectDetail: async () => ({ project: { account_id: ACCOUNT }, config: { agents: [{ name: 'worker' }, { name: 'sales' }] } }),
  listConnectors: async () => ({ connectors: [{ slug: 'kortix', name: 'Kortix', provider: 'kortix', actions: [] }] }),
  getAgentConnectorAccess: async () => ({ agent: 'worker', connectors: [state.cell] }),
  listAgentIdentities: async () => [{ service_account_id: 'sa-worker', name: 'worker', project_id: PROJECT, agent_name: 'worker' }],
  listAssignments: async () => [],
  listRoles: async () => [],
  getRolePermissions: async () => ({ role_id: 'r', key: 'member', actions: [] }),
  getConnectorPolicies: async () => ({ policies: [{ match: '@agents', action: 'block' }], effective: [], default_mode: 'allow' }),
}));

const { UiProvider } = await import('../../providers/ui-provider');
const { AgentKortixView } = await import('./agent-kortix-view');

const unmounts: (() => void)[] = [];
afterEach(() => {
  Object.assign(state, { ...defaults, cell: { ...defaults.cell } });
  for (const unmount of unmounts.splice(0)) unmount();
});

async function mountAgentsView(): Promise<HTMLElement> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmounts.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'synthetic-viewer'}>
          <AgentKortixView projectId={PROJECT} agentName="worker" agentLabel="Worker" kortixPermissions="all" canManageRole canEditRules part="agents" />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return host;
}

const pointer = (host: HTMLElement) => host.querySelector('[data-testid="agent-rules-in-yaml"]')?.textContent ?? null;
const sharedNotice = (host: HTMLElement) => host.querySelector('[data-testid="agent-rules-scope"]');
/** The segments of the "may it act on sales" row: disabled when the rules are read-only. */
const segments = (host: HTMLElement) => [...host.querySelectorAll('[data-testid="agent-boundary-sales"] button')] as HTMLButtonElement[];

describe('Kortix rules only the YAML block writes are read-only', () => {
  test("the agent's own set inline in its block: read-only, a pointer to the file, no shared-set notice", async () => {
    const root = await mountAgentsView();
    expect(pointer(root)).toBe("Worker's rules here are set in kortix.yaml. Edit that file to change them.");
    expect(sharedNotice(root)).toBeNull();
    expect(segments(root).length).toBeGreaterThan(0);
    expect(segments(root).every((button) => button.disabled)).toBe(true);
  });

  test('path access on, the agent on the base rules: a first own set would change access, so read-only', async () => {
    state.cell = { ...state.cell, policy_set: null };
    state.pathAccess = true;
    const root = await mountAgentsView();
    expect(pointer(root)).toBe("Worker's rules here are set in agents/worker.yaml. Edit that file to change them.");
    expect(segments(root).every((button) => button.disabled)).toBe(true);
  });

  test('control: path access off, the agent on the base rules: editable, no pointer', async () => {
    state.cell = { ...state.cell, policy_set: null };
    const root = await mountAgentsView();
    expect(pointer(root)).toBeNull();
    expect(segments(root).length).toBeGreaterThan(0);
    expect(segments(root).some((button) => !button.disabled)).toBe(true);
  });
});
