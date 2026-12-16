import type { BotChatWorker, BotMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { conversationRows, runCorners, type ConversationItem } from './bot-conversation-items';
import { anyThreadWaits, PENDING_WORK_MS, threadedTimeline, threadMessages, threadWorker } from './bot-conversation-threads';

const T0 = Date.parse('2026-12-14T10:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function msg(id: string, seq: number, author: BotMessage['author'], extra: Partial<BotMessage> = {}): BotMessage {
  return {
    message_id: id,
    chat_id: 'chat-1',
    seq,
    author,
    user_id: author === 'person' ? 'user-1' : null,
    session_id: author === 'agent' ? 'worker-1' : null,
    run_id: null,
    task_id: null,
    thread_root_id: null,
    text: `${id} text`,
    files: [],
    source: author === 'person' ? 'person' : 'cli',
    created_at: at(seq),
    ...extra,
  };
}

const worker = (root: string, status: BotChatWorker['status'], session = `w-${root}`): BotChatWorker => ({
  run_id: `run-${root}`,
  session_id: session,
  thread_root_id: root,
  status,
  created_at: at(0),
});

describe('threadedTimeline', () => {
  const later = T0 + PENDING_WORK_MS + 60_000;
  const kinds = (items: ConversationItem[]) => items.map((item) => `${item.kind}:${item.key}`);

  test('each thread reads root, then the Agent\'s first answer as its post, then one link to the rest', () => {
    const messages = [
      msg('a', 1, 'person'),
      msg('r1', 2, 'agent', { thread_root_id: 'a', text: 'First answer', session_id: 'w-a' }),
      msg('r2', 3, 'person', { thread_root_id: 'a' }),
      msg('r3', 4, 'agent', { thread_root_id: 'a', text: '**Done**\nsecond line' }),
      msg('b', 5, 'person'),
      msg('b1', 6, 'agent', { thread_root_id: 'b', text: 'Red, yellow, blue' }),
    ];
    const items = threadedTimeline({ messages, now: later });
    expect(kinds(items)).toEqual(['person:dm:a', 'bot:dm:r1', 'thread:thread:a', 'person:dm:b', 'bot:dm:b1']);
    // The answer is the Agent's full post: its markdown, its session for View work.
    expect(items[1]).toMatchObject({ kind: 'bot', text: 'First answer', workSessionId: 'w-a', streaming: false });
    // The link counts what the timeline does not show, and keeps the answer's time (no time line inside a thread).
    expect(items[2]).toEqual({
      kind: 'thread',
      key: 'thread:a',
      at: at(2),
      thread: { rootId: 'a', replies: 2, more: true, lastAt: at(4), working: false, failed: null, unsent: false },
    });
    // A root's own item carries no thread state: the link is a row of its own on the Agent's side.
    expect(items[0]).not.toHaveProperty('thread');
  });

  test('a person reply before the Agent answers: the answer is still the first Agent post, and the link counts the reply', () => {
    const messages = [msg('a', 1, 'person'), msg('p', 2, 'person', { thread_root_id: 'a' }), msg('r', 3, 'agent', { thread_root_id: 'a' })];
    const items = threadedTimeline({ messages, now: later });
    expect(kinds(items)).toEqual(['person:dm:a', 'bot:dm:r', 'thread:thread:a']);
    expect(items[2]).toMatchObject({ at: at(3), thread: { replies: 1, lastAt: at(2) } });
  });

  test('a running worker with no answer yet draws a working row where the answer will stand', () => {
    const items = threadedTimeline({ messages: [msg('a', 1, 'person')], workers: [worker('a', 'running', 's-a')], now: later });
    expect(items).toEqual([
      expect.objectContaining({ kind: 'person', key: 'dm:a' }),
      { kind: 'working', key: 'working:a', at: at(1), rootId: 'a', sessionId: 's-a' },
    ]);
  });

  test('a person message with no answer works for PENDING_WORK_MS (120 s, as mobile), whoever sent it, after a reload too', () => {
    expect(PENDING_WORK_MS).toBe(120_000);
    const messages = [msg('a', 1, 'person')];
    const has = (now: number, kind: string, list = messages) => threadedTimeline({ messages: list, now }).some((item) => item.kind === kind);
    expect(has(T0 + 1_000 + 110_000, 'working')).toBe(true);
    // Before the chat lists the worker, the row has no session to stream from.
    expect(threadedTimeline({ messages, now: T0 + 2_000 })[1]).toMatchObject({ kind: 'working', sessionId: null });
    expect(has(T0 + 1_000 + PENDING_WORK_MS + 1, 'working')).toBe(false);
    // A follow-up in an answered thread: the link carries the work, not a second working row.
    const followUp = [...messages, msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('f', 30, 'person', { thread_root_id: 'a' })];
    const items = threadedTimeline({ messages: followUp, now: T0 + 40_000 });
    expect(kinds(items)).toEqual(['person:dm:a', 'bot:dm:r', 'thread:thread:a']);
    expect(items[2]).toMatchObject({ thread: { replies: 1, working: true } });
    const answered = [...messages, msg('r', 2, 'agent', { thread_root_id: 'a' })];
    expect(kinds(threadedTimeline({ messages: answered, now: T0 + 3_000 }))).toEqual(['person:dm:a', 'bot:dm:r']);
    expect(anyThreadWaits(followUp, T0 + 40_000)).toBe(true);
    expect(anyThreadWaits(answered, T0 + 3_000)).toBe(false);
  });

  test('a thread with no answer that ends on a notice draws that notice as the failure row, and no link', () => {
    const messages = [msg('a', 1, 'person'), msg('n', 2, 'agent', { source: 'notice', thread_root_id: 'a', text: 'Could not start' })];
    const items = threadedTimeline({ messages, now: later });
    expect(items[1]).toEqual({ kind: 'notice', key: 'dm:n', at: at(2), text: 'Could not start', failure: true });
    expect(items).toHaveLength(2);
    // A later answer replaces it.
    const retried = threadedTimeline({ messages: [...messages, msg('r', 3, 'agent', { thread_root_id: 'a' })], now: later });
    expect(kinds(retried)).toEqual(['person:dm:a', 'bot:dm:r']);
    // While a worker runs again, the notice is not the state.
    const running = threadedTimeline({ messages, workers: [worker('a', 'running')], now: later });
    expect(kinds(running)).toEqual(['person:dm:a', 'working:working:a']);
  });

  test('an answered thread that ends on a notice says so on its link', () => {
    const messages = [msg('a', 1, 'person'), msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('f', 3, 'person', { thread_root_id: 'a' }), msg('n', 4, 'agent', { source: 'notice', thread_root_id: 'a', text: 'Stopped' })];
    const items = threadedTimeline({ messages, now: later });
    expect(items[2]).toMatchObject({ kind: 'thread', thread: { replies: 1, failed: 'Stopped', working: false } });
  });

  test('a root with a reply of this view that did not send carries unsent on its link, even with no other reply', () => {
    const messages = [msg('a', 1, 'person'), msg('r', 2, 'agent', { thread_root_id: 'a' })];
    const items = threadedTimeline({ messages, unsentRoots: new Set(['a']), now: later });
    expect(items[2]).toMatchObject({ kind: 'thread', thread: { rootId: 'a', replies: 0, unsent: true } });
  });

  test('a top-level notice is a quiet row; an Agent\'s own post names its session and links to all its replies', () => {
    const messages = [
      msg('n', 1, 'agent', { source: 'notice', text: 'Agent restarted' }),
      msg('p', 2, 'agent', { session_id: 'sess-9' }),
      msg('pr', 3, 'person', { thread_root_id: 'p' }),
      msg('pn', 4, 'agent', { source: 'notice', thread_root_id: 'p' }),
    ];
    const items = threadedTimeline({ messages, now: later });
    expect(items[0]).toEqual({ kind: 'notice', key: 'dm:n', at: at(1), text: 'Agent restarted' });
    expect(items[1]).toMatchObject({ kind: 'bot', key: 'dm:p', workSessionId: 'sess-9' });
    expect(items[2]).toMatchObject({ kind: 'thread', at: at(2), thread: { replies: 1, more: false, failed: 'pn text' } });
  });

  test('a reply whose root is on an older page waits for that page', () => {
    const items = threadedTimeline({ messages: [msg('r', 5, 'agent', { thread_root_id: 'old' })], now: T0 });
    expect(items).toEqual([]);
  });

  test('the answer and its link stay in one bot run: the link joins nothing, so the post keeps round corners', () => {
    const messages = [msg('a', 1, 'person'), msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('f', 3, 'person', { thread_root_id: 'a' })];
    const rows = conversationRows(threadedTimeline({ messages, now: later }));
    const groups = rows.filter((row) => row.type === 'group');
    expect(groups.map((row) => (row.type === 'group' ? [row.side, row.items.map((item) => item.kind)] : null))).toEqual([
      ['person', ['person']],
      ['bot', ['bot', 'thread']],
    ]);
    const bot = groups[1]!;
    expect(bot.type === 'group' && runCorners(bot.items)).toEqual(['rounded-2xl', '']);
  });
});

describe('threadMessages', () => {
  test('joins the thread read and the chat read, each message once, in seq order', () => {
    const root = msg('a', 1, 'person');
    const reply = msg('r', 3, 'agent', { thread_root_id: 'a' });
    const optimistic = msg('mine', 4, 'person', { thread_root_id: 'a' });
    const other = msg('b', 2, 'person');
    expect(threadMessages('a', [root, reply], [root, other, reply, optimistic]).map((m) => m.message_id)).toEqual(['a', 'r', 'mine']);
  });
});

describe('threadWorker', () => {
  test('names the worker of a thread, running first as the chat lists them', () => {
    const workers = [worker('a', 'running', 's-new'), worker('a', 'done', 's-old'), worker('b', 'done')];
    expect(threadWorker(workers, 'a')?.session_id).toBe('s-new');
    expect(threadWorker(workers, 'c')).toBeNull();
    expect(threadWorker(undefined, 'a')).toBeNull();
  });
});

describe('a channel (addressedOnly)', () => {
  const now = T0 + 30_000;
  const kinds = (items: ConversationItem[]) => items.map((item) => `${item.kind}:${item.key}`);

  test('a message that addresses no agent waits on nobody: no working row', () => {
    const messages = [msg('r1', 1, 'person')];
    expect(kinds(threadedTimeline({ messages, now, addressedOnly: true }))).toEqual(['person:dm:r1']);
    expect(anyThreadWaits(messages, now, true)).toBe(false);
    // The 1:1 rule is unchanged: every message wakes its Agent.
    expect(anyThreadWaits(messages, now)).toBe(true);
  });

  test('a message that addresses an agent waits on it until it answers', () => {
    const messages = [msg('r1', 1, 'person', { agent_name: 'writer' })];
    expect(kinds(threadedTimeline({ messages, now, addressedOnly: true }))).toEqual(['person:dm:r1', 'working:working:r1']);
    expect(anyThreadWaits(messages, now, true)).toBe(true);
  });

  test('a reply in a thread an agent answered reaches it: the thread works', () => {
    const messages = [
      msg('r1', 1, 'person', { agent_name: 'writer' }),
      msg('a1', 2, 'agent', { thread_root_id: 'r1', agent_name: 'writer' }),
      msg('p2', 3, 'person', { thread_root_id: 'r1' }),
    ];
    expect(anyThreadWaits(messages, now, true)).toBe(true);
  });

  test("each agent's posts are a run of their own, so each run is named", () => {
    const items: ConversationItem[] = [
      { kind: 'bot', key: 'dm:a1', text: 'a', at: at(1), streaming: false, post: 'stored', agentName: 'writer' },
      { kind: 'bot', key: 'dm:a2', text: 'b', at: at(2), streaming: false, post: 'stored', agentName: 'analyst' },
      { kind: 'thread', key: 'thread:x', at: at(2), thread: { rootId: 'x', replies: 1, more: true, lastAt: null, working: false, failed: null, unsent: false } },
    ];
    const groups = conversationRows(items).filter((row) => row.type === 'group');
    expect(groups.map((row) => (row.type === 'group' ? row.items.map((item) => item.key) : []))).toEqual([['dm:a1'], ['dm:a2', 'thread:x']]);
  });
});

describe('a channel drawn as Slack (collapsed)', () => {
  const now = T0 + 30_000;
  const kinds = (items: ConversationItem[]) => items.map((item) => `${item.kind}:${item.key}`);
  const channelWorker = (root: string, status: BotChatWorker['status'], agent: string) => ({ ...worker(root, status), agent_name: agent });

  test('the timeline holds the top-level messages only; each thread is one summary row', () => {
    const messages = [
      msg('r1', 1, 'person', { agent_name: 'writer' }),
      msg('a1', 2, 'agent', { thread_root_id: 'r1', agent_name: 'writer' }),
      msg('p2', 3, 'person', { thread_root_id: 'r1', user_id: 'user-2' }),
      msg('a2', 4, 'agent', { thread_root_id: 'r1', agent_name: 'writer' }),
      msg('r2', 5, 'person'),
    ];
    const items = threadedTimeline({ messages, now: T0 + PENDING_WORK_MS + 60_000, addressedOnly: true, collapsed: true });
    expect(kinds(items)).toEqual(['person:dm:r1', 'thread:thread:r1', 'person:dm:r2']);
    expect(items[1]).toEqual({
      kind: 'thread',
      key: 'thread:r1',
      at: at(1),
      thread: { rootId: 'r1', replies: 3, more: false, lastAt: at(4), working: false, failed: null, unsent: false, repliers: 'a:writer,p:user-2', agent: 'writer' },
    });
  });

  test('a plain post to the lead agent works at once: the summary names the agent, no working row', () => {
    const messages = [msg('r1', 1, 'person', { agent_name: 'writer' })];
    const items = threadedTimeline({ messages, now, addressedOnly: true, collapsed: true });
    expect(kinds(items)).toEqual(['person:dm:r1', 'thread:thread:r1']);
    expect(items[1]).toMatchObject({ thread: { replies: 0, working: true, agent: 'writer', repliers: '' } });
  });

  test("the running worker's agent names the work, a follow-up included", () => {
    const messages = [msg('r1', 1, 'person', { agent_name: 'writer' }), msg('a1', 2, 'agent', { thread_root_id: 'r1', agent_name: 'writer' })];
    const items = threadedTimeline({ messages, workers: [channelWorker('r1', 'running', 'analyst')], now, addressedOnly: true, collapsed: true });
    expect(items[1]).toMatchObject({ thread: { replies: 1, working: true, agent: 'analyst' } });
  });

  test('a thread that ended on a notice says so in its summary; the notice is no reply', () => {
    const messages = [msg('r1', 1, 'person', { agent_name: 'writer' }), msg('n', 2, 'agent', { thread_root_id: 'r1', source: 'notice', text: 'Could not start' })];
    const items = threadedTimeline({ messages, now: T0 + PENDING_WORK_MS + 60_000, addressedOnly: true, collapsed: true });
    expect(items[1]).toMatchObject({ thread: { replies: 0, working: false, failed: 'Could not start' } });
  });

  test('a message that woke nobody and has no reply has no summary', () => {
    expect(kinds(threadedTimeline({ messages: [msg('r1', 1, 'person')], now, addressedOnly: true, collapsed: true }))).toEqual(['person:dm:r1']);
  });
});
