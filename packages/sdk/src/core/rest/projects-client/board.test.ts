/**
 * Channels on the Board (flag `kortix_v2_ux`): a channel is a topic chat of
 * the workspace with the same stored-message model as a person's 1:1 chat
 * with an agent. Each function reaches one route of `BOARD_ROUTES`
 * (`@kortix/api-contract` board.ts) under `/workspaces/:id/board/channels`.
 */
import { describe, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import { createKortix } from '../../client/kortix';
import {
  createBoardChannel,
  getBoardChannel,
  listBoardChannelMessages,
  listBoardChannels,
  listBoardChannelWorkers,
  postBoardChannelMessage,
  updateBoardChannel,
  type BoardChannel,
  type BoardChannelWorker,
} from './board';
import type { BotMessage } from './bots';

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

type Call = { key: string; body: unknown };

function serve(routes: Record<string, { status: number; body: unknown }>, calls: Call[]) {
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url.pathname}${url.search}`;
    const raw = init.body != null ? await new Response(init.body as BodyInit).text() : '';
    calls.push({ key, body: raw ? JSON.parse(raw) : null });
    const route = routes[key] ?? { status: 404, body: { error: 'Not found', code: 'board_channel_not_found' } };
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const CH = '7b2c0000-0000-4000-8000-000000000001';
const ROOT = '7b2c0000-0000-4000-8000-0000000000a1';
const base = `/workspaces/P1/board/channels`;

const CHANNEL: BoardChannel = {
  channel_id: CH,
  project_id: 'P1',
  name: 'launch',
  topic: 'The launch plan',
  agents: ['writer', 'ops'],
  created_by_user_id: '7b2c0000-0000-4000-8000-0000000000f1',
  last_message: { text: 'Draft is up.', at: '2026-12-15T10:00:00.000Z', author: 'agent', agent_name: 'writer' },
  created_at: '2026-12-15T09:00:00.000Z',
  updated_at: '2026-12-15T10:00:00.000Z',
};

const MESSAGE: BotMessage = {
  message_id: ROOT,
  chat_id: CH,
  seq: 1,
  author: 'person',
  user_id: '7b2c0000-0000-4000-8000-0000000000f1',
  session_id: null,
  run_id: null,
  task_id: null,
  thread_root_id: null,
  agent_name: 'writer',
  text: '@writer draft the launch post',
  files: [],
  source: 'person',
  created_at: '2026-12-15T10:00:00.000Z',
};

const WORKER: BoardChannelWorker = {
  run_id: '7b2c0000-0000-4000-8000-0000000000c1',
  session_id: 'kses_worker',
  thread_root_id: ROOT,
  status: 'running',
  created_at: '2026-12-15T10:00:01.000Z',
  agent_name: 'writer',
};

describe('board channels', () => {
  test('listBoardChannels reads the list and returns the channels', async () => {
    const calls: Call[] = [];
    serve({ [`GET ${base}`]: { status: 200, body: { channels: [CHANNEL] } } }, calls);
    expect(await listBoardChannels('P1')).toEqual([CHANNEL]);
    expect(calls.map((c) => c.key)).toEqual([`GET ${base}`]);
  });

  test('createBoardChannel posts the input and returns the created channel', async () => {
    const calls: Call[] = [];
    serve({ [`POST ${base}`]: { status: 201, body: { channel: CHANNEL } } }, calls);
    expect(await createBoardChannel('P1', { name: 'launch', topic: 'The launch plan', agents: ['writer', 'ops'] })).toEqual(CHANNEL);
    expect(calls).toEqual([{ key: `POST ${base}`, body: { name: 'launch', topic: 'The launch plan', agents: ['writer', 'ops'] } }]);
  });

  test('a taken name rejects with the ApiError and its code', async () => {
    serve({ [`POST ${base}`]: { status: 409, body: { error: 'Taken', code: 'board_channel_name_taken' } } }, []);
    const error = await createBoardChannel('P1', { name: 'launch' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).code).toBe('board_channel_name_taken');
  });

  test('getBoardChannel reads one channel; a missing one rejects with 404 board_channel_not_found', async () => {
    const calls: Call[] = [];
    serve({ [`GET ${base}/${CH}`]: { status: 200, body: { channel: CHANNEL } } }, calls);
    expect(await getBoardChannel('P1', CH)).toEqual(CHANNEL);
    const error = await getBoardChannel('P1', 'gone').catch((e: unknown) => e);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).code).toBe('board_channel_not_found');
    expect(calls.map((c) => c.key)).toEqual([`GET ${base}/${CH}`, `GET ${base}/gone`]);
  });

  test('updateBoardChannel patches the topic and the agents and returns the channel', async () => {
    const calls: Call[] = [];
    const changed = { ...CHANNEL, topic: 'Ship it', agents: ['writer'] };
    serve({ [`PATCH ${base}/${CH}`]: { status: 200, body: { channel: changed } } }, calls);
    expect(await updateBoardChannel('P1', CH, { topic: 'Ship it', agents: ['writer'] })).toEqual(changed);
    expect(calls).toEqual([{ key: `PATCH ${base}/${CH}`, body: { topic: 'Ship it', agents: ['writer'] } }]);
  });

  test('listBoardChannelMessages reads one page; before, limit, q and thread_root_id go out as query values', async () => {
    const calls: Call[] = [];
    const page = { messages: [MESSAGE], has_more: false };
    serve(
      {
        [`GET ${base}/${CH}/messages`]: { status: 200, body: page },
        [`GET ${base}/${CH}/messages?before=41&limit=50&q=draft&thread_root_id=${ROOT}`]: { status: 200, body: page },
      },
      calls,
    );
    expect(await listBoardChannelMessages('P1', CH)).toEqual(page);
    expect(await listBoardChannelMessages('P1', CH, { before: 41, limit: 50, q: 'draft', thread_root_id: ROOT })).toEqual(page);
    expect(calls.map((c) => c.key)).toEqual([
      `GET ${base}/${CH}/messages`,
      `GET ${base}/${CH}/messages?before=41&limit=50&q=draft&thread_root_id=${ROOT}`,
    ]);
  });

  test('postBoardChannelMessage sends the body as given and returns the stored message', async () => {
    const calls: Call[] = [];
    serve({ [`POST ${base}/${CH}/messages`]: { status: 201, body: { message: MESSAGE } } }, calls);
    const body = { message_id: ROOT, text: '@writer draft the launch post', agent_name: 'writer' };
    expect(await postBoardChannelMessage('P1', CH, body)).toEqual(MESSAGE);
    expect(calls).toEqual([{ key: `POST ${base}/${CH}/messages`, body }]);
  });

  test('a post to a thread of another agent rejects with 409 board_thread_agent', async () => {
    serve({ [`POST ${base}/${CH}/messages`]: { status: 409, body: { error: 'Other agent', code: 'board_thread_agent' } } }, []);
    const error = await postBoardChannelMessage('P1', CH, { message_id: ROOT, text: 'hi', thread_root_id: ROOT, agent_name: 'ops' }).catch((e: unknown) => e);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).code).toBe('board_thread_agent');
  });

  test('listBoardChannelWorkers returns the workers with their agent', async () => {
    const calls: Call[] = [];
    serve({ [`GET ${base}/${CH}/workers`]: { status: 200, body: { workers: [WORKER] } } }, calls);
    expect(await listBoardChannelWorkers('P1', CH)).toEqual([WORKER]);
    expect(calls.map((c) => c.key)).toEqual([`GET ${base}/${CH}/workers`]);
  });

  test('a "." or ".." id is refused before any request', async () => {
    const calls: Call[] = [];
    serve({}, calls);
    await expect(getBoardChannel('P1', '..')).rejects.toThrow('channel id');
    await expect(listBoardChannels('.')).rejects.toThrow('workspace id');
    expect(calls).toEqual([]);
  });

  test('the facade reaches every route as project(id).board.channels', async () => {
    const calls: Call[] = [];
    serve(
      {
        [`GET ${base}`]: { status: 200, body: { channels: [CHANNEL] } },
        [`POST ${base}`]: { status: 201, body: { channel: CHANNEL } },
        [`GET ${base}/${CH}`]: { status: 200, body: { channel: CHANNEL } },
        [`PATCH ${base}/${CH}`]: { status: 200, body: { channel: CHANNEL } },
        [`GET ${base}/${CH}/messages?thread_root_id=${ROOT}`]: { status: 200, body: { messages: [MESSAGE], has_more: false } },
        [`POST ${base}/${CH}/messages`]: { status: 201, body: { message: MESSAGE } },
        [`GET ${base}/${CH}/workers`]: { status: 200, body: { workers: [WORKER] } },
      },
      calls,
    );
    const channels = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' }).project('P1').board.channels;
    expect(await channels.list()).toEqual([CHANNEL]);
    expect(await channels.create({ name: 'launch' })).toEqual(CHANNEL);
    expect(await channels.get(CH)).toEqual(CHANNEL);
    expect(await channels.update(CH, { topic: 'x' })).toEqual(CHANNEL);
    expect((await channels.messages(CH, { thread_root_id: ROOT })).messages).toEqual([MESSAGE]);
    expect(await channels.post(CH, { message_id: ROOT, text: 'hi' })).toEqual(MESSAGE);
    expect(await channels.workers(CH)).toEqual([WORKER]);
    expect(calls.map((c) => c.key)).toEqual([
      `GET ${base}`,
      `POST ${base}`,
      `GET ${base}/${CH}`,
      `PATCH ${base}/${CH}`,
      `GET ${base}/${CH}/messages?thread_root_id=${ROOT}`,
      `POST ${base}/${CH}/messages`,
      `GET ${base}/${CH}/workers`,
    ]);
  });
});
