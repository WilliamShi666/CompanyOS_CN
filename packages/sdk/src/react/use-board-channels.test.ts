/**
 * The Board channel hooks (flag `kortix_v2_ux`): the channel list and one
 * channel, their writes, a channel's stored messages (read and re-read the
 * way the 1:1 Agent chat reads its own), the optimistic post, and the
 * workers of its threads.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { BoardChannel, BoardChannelWorker } from '../core/rest/projects-client/board';
import type { BotMessage } from '../core/rest/projects-client/bots';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { QueryClient, QueryClientProvider, environmentManager, notifyManager } = await import('@tanstack/react-query');
const hooks = await import('./use-board-channels');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');
const { ApiError } = await import('../core/http/api-client');
const { useSyncStore } = await import('../browser/stores/sync-store');

notifyManager.setScheduler((callback) => queueMicrotask(callback));
environmentManager.setIsServer(() => false);

const CH = '7b2c0000-0000-4000-8000-000000000001';
const ROOT = '7b2c0000-0000-4000-8000-0000000000a1';
const base = 'http://test.local/workspaces/P1/board/channels';
const messagesUrl = `${base}/${CH}/messages`;

const CHANNEL: BoardChannel = {
  channel_id: CH,
  project_id: 'P1',
  name: 'launch',
  topic: 'The launch plan',
  agents: ['writer'],
  created_by_user_id: null,
  last_message: null,
  created_at: '2026-12-15T09:00:00.000Z',
  updated_at: '2026-12-15T09:00:00.000Z',
};

function row(seq: number, extra: Partial<BotMessage> = {}): BotMessage {
  return {
    message_id: `7b2c0000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: CH,
    seq,
    author: 'person',
    user_id: null,
    session_id: null,
    run_id: null,
    task_id: null,
    thread_root_id: null,
    agent_name: null,
    text: `message ${seq}`,
    files: [],
    source: 'person',
    created_at: new Date(Date.parse('2026-12-15T10:00:00Z') + seq * 60_000).toISOString(),
    ...extra,
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Answers by `METHOD url`; every request is kept in `calls`, every body in `bodies`. */
let answers: Record<string, () => Promise<Response> | Response> = {};
let calls: string[] = [];
let bodies: unknown[] = [];
beforeEach(() => {
  answers = {};
  calls = [];
  bodies = [];
  useSyncStore.getState().reset();
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = request ? request.url : String(input);
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url}`;
    calls.push(key);
    if (method !== 'GET') {
      const raw = init?.body != null ? await new Response(init.body as BodyInit).text() : request ? await request.clone().text() : '';
      bodies.push(raw ? JSON.parse(raw) : null);
    }
    const answer = answers[key];
    return answer ? answer() : json(404, { error: 'Not found', code: 'board_channel_not_found' });
  }) as typeof fetch;
});

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  jest.useRealTimers();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Render `use` in a probe; `last()` is its newest value. */
async function mount<T>(use: () => T, client = newClient()) {
  const seen: T[] = [];
  function Probe() {
    seen.push(use());
    return null;
  }
  await act(async () => {
    renderer = create(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
  });
  await flush();
  return { client, last: () => seen[seen.length - 1]! };
}

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}

describe('useBoardChannels and useBoardChannel', () => {
  test('the list reads the channels under qk.project.boardChannels; nothing is read without a project id', async () => {
    answers[`GET ${base}`] = () => json(200, { channels: [CHANNEL] });
    const { client, last } = await mount(() => hooks.useBoardChannels('P1'));
    expect(last().data).toEqual([CHANNEL]);
    expect(client.getQueryData<BoardChannel[]>(qk.project.boardChannels('P1'))).toEqual([CHANNEL]);
    calls = [];
    await mount(() => hooks.useBoardChannels(null));
    await mount(() => hooks.useBoardChannels('P1', { enabled: false }), newClient());
    expect(calls).toEqual([]);
  });

  test('one channel shows its cached list row at once, then its own read', async () => {
    const client = newClient();
    client.setQueryData(qk.project.boardChannels('P1'), [CHANNEL]);
    const gate = deferred();
    answers[`GET ${base}/${CH}`] = () => gate.promise;
    const { last } = await mount(() => hooks.useBoardChannel('P1', CH), client);
    expect(last().data).toEqual(CHANNEL);
    const fresh = { ...CHANNEL, topic: 'Fresh' };
    await act(async () => gate.resolve(json(200, { channel: fresh })));
    await flush();
    expect(last().data).toEqual(fresh);
  });

  test('a created channel joins the cached list first and fills its own entry', async () => {
    const client = newClient();
    const older = { ...CHANNEL, channel_id: '7b2c0000-0000-4000-8000-000000000002', name: 'older' };
    client.setQueryData(qk.project.boardChannels('P1'), [older]);
    answers[`POST ${base}`] = () => json(201, { channel: CHANNEL });
    const { last } = await mount(() => hooks.useCreateBoardChannel('P1'), client);
    await act(async () => {
      await last().mutateAsync({ name: 'launch', agents: ['writer'] });
    });
    expect(bodies).toEqual([{ name: 'launch', agents: ['writer'] }]);
    expect(client.getQueryData<BoardChannel[]>(qk.project.boardChannels('P1'))?.map((c) => c.name)).toEqual(['launch', 'older']);
    expect(client.getQueryData<BoardChannel>(qk.project.boardChannel('P1', CH))).toEqual(CHANNEL);
  });

  test('an update shows at once in the channel and its list row; a refusal puts the old values back', async () => {
    const client = newClient();
    client.setQueryData(qk.project.boardChannels('P1'), [CHANNEL]);
    client.setQueryData(qk.project.boardChannel('P1', CH), CHANNEL);
    const gate = deferred();
    answers[`PATCH ${base}/${CH}`] = () => gate.promise;
    const { last } = await mount(() => hooks.useUpdateBoardChannel('P1', CH), client);
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = last().mutateAsync({ topic: 'Ship it' }).catch((e: unknown) => e);
    });
    await flush();
    expect(client.getQueryData<BoardChannel>(qk.project.boardChannel('P1', CH))?.topic).toBe('Ship it');
    expect(client.getQueryData<BoardChannel[]>(qk.project.boardChannels('P1'))?.[0]?.topic).toBe('Ship it');
    await act(async () => {
      gate.resolve(json(403, { error: 'Forbidden', code: 'board_agent_forbidden' }));
      expect(await pending).toBeInstanceOf(ApiError);
    });
    await flush();
    expect(client.getQueryData<BoardChannel>(qk.project.boardChannel('P1', CH))?.topic).toBe('The launch plan');
    expect(client.getQueryData<BoardChannel[]>(qk.project.boardChannels('P1'))?.[0]?.topic).toBe('The launch plan');
  });
});

describe('useBoardChannelMessages', () => {
  test('reads the newest page oldest first; threadRootId reads one thread under its own key', async () => {
    answers[`GET ${messagesUrl}?limit=50`] = () => json(200, { messages: [row(2), row(1)], has_more: false });
    answers[`GET ${messagesUrl}?limit=50&thread_root_id=${ROOT}`] = () => json(200, { messages: [row(1, { message_id: ROOT })], has_more: false });
    const client = newClient();
    const whole = await mount(() => hooks.useBoardChannelMessages('P1', CH), client);
    expect(whole.last().messages.map((m) => m.seq)).toEqual([1, 2]);
    const thread = await mount(() => hooks.useBoardChannelMessages('P1', CH, { threadRootId: ROOT }), client);
    expect(thread.last().messages.map((m) => m.message_id)).toEqual([ROOT]);
    expect(client.getQueryData(qk.project.boardChannelThreadMessages('P1', CH, ROOT))).toBeDefined();
    expect(qk.project.boardChannelThreadMessages('P1', CH, ROOT).slice(0, qk.project.boardChannelMessages('P1', CH).length)).toEqual([
      ...qk.project.boardChannelMessages('P1', CH),
    ]);
  });

  test('reads nothing without ids or when disabled', async () => {
    await mount(() => hooks.useBoardChannelMessages('P1', null));
    await mount(() => hooks.useBoardChannelMessages('P1', CH, { enabled: false }), newClient());
    expect(calls).toEqual([]);
  });

  test('re-reads every 10 s while idle (another member posts) and every 5 s when live', async () => {
    jest.useFakeTimers();
    answers[`GET ${messagesUrl}?limit=50`] = () => json(200, { messages: [row(1)], has_more: false });
    await mount(() => hooks.useBoardChannelMessages('P1', CH));
    expect(calls.length).toBe(1);
    await act(async () => {
      jest.advanceTimersByTime(5_100);
    });
    await flush();
    expect(calls.length).toBe(1);
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    await flush();
    expect(calls.length).toBe(2);
    await act(async () => renderer?.unmount());
    renderer = null;

    calls = [];
    await mount(() => hooks.useBoardChannelMessages('P1', CH, { live: true }), newClient());
    expect(calls.length).toBe(1);
    await act(async () => {
      jest.advanceTimersByTime(5_100);
    });
    await flush();
    expect(calls.length).toBe(2);
  });
});

describe('usePostBoardChannelMessage', () => {
  test("the person's message shows at once in the channel and its thread, with the channel's id and the agent; the stored one replaces it", async () => {
    answers[`GET ${messagesUrl}?limit=50`] = () => json(200, { messages: [row(1, { message_id: ROOT })], has_more: false });
    answers[`GET ${messagesUrl}?limit=50&thread_root_id=${ROOT}`] = () => json(200, { messages: [row(1, { message_id: ROOT })], has_more: false });
    const gate = deferred();
    answers[`POST ${messagesUrl}`] = () => gate.promise;
    const client = newClient();
    const view = await mount(
      () => ({ whole: hooks.useBoardChannelMessages('P1', CH), thread: hooks.useBoardChannelMessages('P1', CH, { threadRootId: ROOT }), post: hooks.usePostBoardChannelMessage('P1', CH) }),
      client,
    );
    let pending!: Promise<BotMessage>;
    await act(async () => {
      pending = view.last().post.mutateAsync({ text: '@writer and the deck?', thread_root_id: ROOT, agent_name: 'writer' });
    });
    await flush();
    const draft = view.last().whole.messages.at(-1)!;
    expect(draft).toMatchObject({ author: 'person', source: 'person', chat_id: CH, seq: 2, thread_root_id: ROOT, agent_name: 'writer', text: '@writer and the deck?' });
    expect(view.last().thread.messages.map((m) => m.message_id)).toEqual([ROOT, draft.message_id]);
    expect(bodies).toEqual([{ message_id: draft.message_id, text: '@writer and the deck?', thread_root_id: ROOT, agent_name: 'writer' }]);

    const stored = row(2, { message_id: draft.message_id, thread_root_id: ROOT, agent_name: 'writer', text: '@writer and the deck?', user_id: 'u1' });
    answers[`GET ${messagesUrl}?limit=50`] = () => json(200, { messages: [row(1, { message_id: ROOT }), stored], has_more: false });
    await act(async () => {
      gate.resolve(json(201, { message: stored }));
      await pending;
    });
    await flush();
    expect(view.last().whole.messages.find((m) => m.message_id === draft.message_id)?.user_id).toBe('u1');
  });

  test('a refusal takes the message back out and rejects with the ApiError (409 board_thread_agent); on settle the workers and the list read again', async () => {
    answers[`GET ${messagesUrl}?limit=50`] = () => json(200, { messages: [row(1)], has_more: false });
    answers[`POST ${messagesUrl}`] = () => json(409, { error: 'Another agent', code: 'board_thread_agent' });
    const client = newClient();
    client.setQueryData(qk.project.boardChannels('P1'), [CHANNEL]);
    client.setQueryData(qk.project.boardChannelWorkers('P1', CH), []);
    const view = await mount(() => ({ whole: hooks.useBoardChannelMessages('P1', CH), post: hooks.usePostBoardChannelMessage('P1', CH) }), client);
    let error: unknown;
    await act(async () => {
      error = await view.last().post.mutateAsync({ text: 'hi', thread_root_id: ROOT, agent_name: 'ops' }).catch((e: unknown) => e);
    });
    await flush();
    expect(error).toBeInstanceOf(ApiError);
    expect((error as InstanceType<typeof ApiError>).code).toBe('board_thread_agent');
    expect(view.last().whole.messages.map((m) => m.seq)).toEqual([1]);
    const state = (key: readonly unknown[]) => client.getQueryCache().find({ queryKey: key, exact: true })!.state;
    expect(state(qk.project.boardChannelWorkers('P1', CH)).isInvalidated).toBe(true);
    expect(state(qk.project.boardChannels('P1')).isInvalidated).toBe(true);
  });
});

describe('useBoardChannelWorkers', () => {
  const worker = (status: BoardChannelWorker['status']): BoardChannelWorker => ({
    run_id: '7b2c0000-0000-4000-8000-0000000000c1',
    session_id: 'kses_worker',
    thread_root_id: ROOT,
    status,
    created_at: '2026-12-15T10:00:01.000Z',
    agent_name: 'writer',
  });

  test('reads the workers, and re-reads every 5 s while one runs', async () => {
    jest.useFakeTimers();
    answers[`GET ${base}/${CH}/workers`] = () => json(200, { workers: [worker('running')] });
    const { last } = await mount(() => hooks.useBoardChannelWorkers('P1', CH));
    expect(last().data).toEqual([worker('running')]);
    expect(calls.length).toBe(1);
    answers[`GET ${base}/${CH}/workers`] = () => json(200, { workers: [worker('done')] });
    await act(async () => {
      jest.advanceTimersByTime(5_100);
    });
    await flush();
    expect(calls.length).toBe(2);
    expect(last().data?.[0]?.status).toBe('done');
    await act(async () => {
      jest.advanceTimersByTime(5_100);
    });
    await flush();
    expect(calls.length).toBe(2);
  });
});
