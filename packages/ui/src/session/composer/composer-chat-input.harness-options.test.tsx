import { afterEach, describe, expect, mock, test } from 'bun:test';
import { createElement, type ComponentProps } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

import type { HarnessId, ProviderListResponse } from '@kortix/sdk';
import { KortixWorkspaceProvider, resetIdentityState } from '@kortix/sdk/react';
import { validateHarnessOptions } from '../../../../api-contract/src/harness-registry';
import type { ComposerOptions } from './composer-chat-input';
import type { HarnessOptions } from './harness-selector';
import type { SessionChatInput } from './session-chat-input';

let latestInner: ComponentProps<typeof SessionChatInput> | undefined;

const realInput = await import('./session-chat-input');
mock.module('./session-chat-input', () => ({
  ...realInput,
  SessionChatInput: (props: ComponentProps<typeof SessionChatInput>) => {
    latestInner = props;
    return null;
  },
}));

const mockProviders: ProviderListResponse = {
  connected: ['kortix'],
  default: { kortix: 'openai/gpt-5' },
  all: [
    {
      id: 'kortix',
      name: 'Kortix',
      source: 'gateway',
      env: [],
      options: {},
      models: {
        'openai/gpt-5': {
          id: 'openai/gpt-5',
          name: 'GPT-5',
          enabled: true,
          available: true,
          wire_apis: ['openai-responses'],
        },
        'anthropic/claude-sonnet-4': {
          id: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
          enabled: true,
          available: true,
          wire_apis: ['anthropic-messages'],
        },
      },
    },
  ],
} as unknown as ProviderListResponse;

const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useRuntimeAgents: () => ({ data: [{ name: 'kortix', mode: 'primary' }] }),
  useRuntimeProviders: () => ({ data: mockProviders, isLoading: false }),
  useRuntimeConfig: () => ({ data: undefined }),
  useRuntimeCommands: () => ({ data: [] }),
  useProjectConfig: () => undefined,
}));

const { ComposerChatInput } = await import('./composer-chat-input');

let root: ReactTestRenderer | undefined;
let queryClient: QueryClient | undefined;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  queryClient?.clear();
  queryClient = undefined;
  latestInner = undefined;
  resetIdentityState();
});

async function mountComposer(props?: Partial<ComponentProps<typeof ComposerChatInput>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient = client;
  const sent: ComposerOptions[] = [];
  const renderElement = (nextProps?: Partial<ComponentProps<typeof ComposerChatInput>>) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        KortixWorkspaceProvider,
        { projectId: 'synthetic-workspace' },
        createElement(ComposerChatInput, {
          projectId: 'synthetic-workspace',
          onSend: async (_text, _files, options) => {
            sent.push(options);
          },
          ...props,
          ...nextProps,
        }),
      ),
    );
  await act(async () => {
    root = create(renderElement());
  });
  return {
    sent,
    rerender: async (nextProps: Partial<ComponentProps<typeof ComposerChatInput>>) => {
      await act(async () => {
        root?.update(renderElement(nextProps));
      });
    },
  };
}

describe('ComposerChatInput harness option pruning across harness switches', () => {
  test('switching from codex with reasoning_effort to claude-code drops incompatible keys and preserves shared subagent_isolation', async () => {
    const { sent } = await mountComposer({ defaultHarness: 'codex' });

    await act(async () => {
      latestInner?.onHarnessOptionsChange?.({
        subagent_isolation: 'separate',
        reasoning_effort: 'high',
        sandbox_mode: 'danger-full-access',
      });
    });
    expect(latestInner?.harnessOptions).toEqual({
      subagent_isolation: 'separate',
      reasoning_effort: 'high',
      sandbox_mode: 'danger-full-access',
    });

    await act(async () => {
      latestInner?.onHarnessChange?.('claude-code');
    });
    expect(latestInner?.harness).toBe('claude-code');
    expect(latestInner?.harnessOptions).toEqual({ subagent_isolation: 'separate' });

    await act(async () => {
      await latestInner?.onSend('hello', undefined, [], undefined, 'composer');
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.harness).toBe('claude-code');
    expect(sent[0]?.harness_options).toEqual({ subagent_isolation: 'separate' });
    expect(validateHarnessOptions('claude-code', sent[0]?.harness_options).success).toBe(true);
  });

  test('switching from codex with only reasoning_effort to claude-code omits harness_options without inventing defaults', async () => {
    const { sent } = await mountComposer({ defaultHarness: 'codex' });

    await act(async () => {
      latestInner?.onHarnessOptionsChange?.({ reasoning_effort: 'high' });
    });
    await act(async () => {
      latestInner?.onHarnessChange?.('claude-code');
    });
    expect(latestInner?.harnessOptions).toEqual({});

    await act(async () => {
      await latestInner?.onSend('hello', undefined, [], undefined, 'composer');
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.harness).toBe('claude-code');
    expect(sent[0]?.harness_options).toBeUndefined();
    expect(validateHarnessOptions('claude-code', sent[0]?.harness_options).success).toBe(true);
  });

  test('switching from claude-code with permission_mode to codex drops permission_mode and preserves shared subagent_isolation', async () => {
    const { sent } = await mountComposer({ defaultHarness: 'claude-code' });

    await act(async () => {
      latestInner?.onHarnessOptionsChange?.({
        subagent_isolation: 'same',
        permission_mode: 'acceptEdits',
      });
    });
    await act(async () => {
      latestInner?.onHarnessChange?.('codex');
    });
    expect(latestInner?.harness).toBe('codex');
    expect(latestInner?.harnessOptions).toEqual({ subagent_isolation: 'same' });

    await act(async () => {
      await latestInner?.onSend('hello', undefined, [], undefined, 'composer');
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.harness).toBe('codex');
    expect(sent[0]?.harness_options).toEqual({ subagent_isolation: 'same' });
    expect(validateHarnessOptions('codex', sent[0]?.harness_options).success).toBe(true);
  });

  test('re-selecting the same harness ID leaves harness options unchanged without emitting onHarnessOptionsChange', async () => {
    const optionUpdates: HarnessOptions[] = [];
    const { sent } = await mountComposer({
      defaultHarness: 'codex',
      onHarnessOptionsChange: (next) => optionUpdates.push(next),
    });

    await act(async () => {
      latestInner?.onHarnessOptionsChange?.({
        subagent_isolation: 'separate',
        reasoning_effort: 'high',
      });
    });
    expect(optionUpdates).toHaveLength(1);

    await act(async () => {
      latestInner?.onHarnessChange?.('codex');
    });
    expect(optionUpdates).toHaveLength(1);
    expect(latestInner?.harnessOptions).toEqual({
      subagent_isolation: 'separate',
      reasoning_effort: 'high',
    });

    await act(async () => {
      await latestInner?.onSend('hello', undefined, [], undefined, 'composer');
    });
    expect(sent[0]?.harness).toBe('codex');
    expect(sent[0]?.harness_options).toEqual({
      subagent_isolation: 'separate',
      reasoning_effort: 'high',
    });
  });

  test('controlled harness switch notifies sanitized options and send-time payload strips stale incompatible keys', async () => {
    const optionUpdates: HarnessOptions[] = [];
    const harnessUpdates: HarnessId[] = [];
    const { sent, rerender } = await mountComposer({
      harness: 'codex',
      harnessOptions: { subagent_isolation: 'separate', reasoning_effort: 'high' },
      onHarnessChange: (next) => harnessUpdates.push(next),
      onHarnessOptionsChange: (next) => optionUpdates.push(next),
    });

    await act(async () => {
      latestInner?.onHarnessChange?.('claude-code');
    });
    expect(harnessUpdates).toEqual(['claude-code']);
    expect(optionUpdates).toEqual([{ subagent_isolation: 'separate' }]);

    // Even if a controlled caller updates `harness` while leaving stale `harnessOptions`,
    // `onSend` still strips incompatible keys before hitting the strict API schema.
    await rerender({
      harness: 'claude-code',
      harnessOptions: { subagent_isolation: 'separate', reasoning_effort: 'high' },
    });
    await act(async () => {
      await latestInner?.onSend('hello', undefined, [], undefined, 'composer');
    });
    expect(sent[0]?.harness).toBe('claude-code');
    expect(sent[0]?.harness_options).toEqual({ subagent_isolation: 'separate' });
    expect(validateHarnessOptions('claude-code', sent[0]?.harness_options).success).toBe(true);
  });
});
