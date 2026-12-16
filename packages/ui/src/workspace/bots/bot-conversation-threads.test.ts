import type { BotChatWorker, BotMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { conversationRows, runPartCorners, type ConversationItem } from './bot-conversation-items';
import { anyThreadWaits, chatTimeline, PENDING_WORK_MS, threadItems, threadMessages, threadWorker } from './bot-conversation-threads';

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

describe('threadItems', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const url = `/workspaces/22222222-2222-4222-8222-222222222222/artifacts/${ID}`;
  const post = { artifacts: [{ artifact_id: ID, url }] } as unknown as Partial<BotMessage>;
  const shown = (items: ConversationItem[]) => items.map((item) => ((item.kind === 'bot' && item.artifacts) || []).length);

  test('a closing reply that links to the document just posted draws no second card', () => {
    const link = { thread_root_id: 'a', text: `Done: [the plan](${url})` };
    expect(shown(threadItems([msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a', ...post }), msg('a2', 3, 'agent', link)]))).toEqual([0, 1, 0]);
    const share = { thread_root_id: 'a', text: `Share it: https://kortix.com/share/artifact/${ID}` };
    expect(shown(threadItems([msg('a1', 2, 'agent', { thread_root_id: 'a', ...post }), msg('a2', 3, 'agent', share)]))).toEqual([1, 0]);
    // A new ask, another thread, or a document handed over again shows it again.
    expect(
      shown(
        threadItems([
          msg('a1', 2, 'agent', { thread_root_id: 'a', ...post }),
          msg('b1', 3, 'agent', { ...link, thread_root_id: 'b' }),
          msg('a2', 4, 'agent', { thread_root_id: 'a', ...post }),
          msg('a3', 5, 'person', { thread_root_id: 'a' }),
          msg('a4', 6, 'agent', link),
        ]),
      ),
    ).toEqual([1, 1, 1, 0, 1]);
  });
});

describe('chatTimeline', () => {
  const later = T0 + PENDING_WORK_MS + 60_000;
  const kinds = (items: ConversationItem[]) => items.map((item) => `${item.kind}:${item.key}`);
  const answers = (items: ConversationItem[], key: string) => {
    const item = items.find((i) => i.key === `dm:${key}`);
    return item?.kind === 'bot' || item?.kind === 'person' ? (item.answers ?? null) : null;
  };

  test('every message and every post shows, in the order they landed, whatever its thread', () => {
    const messages = [
      msg('a', 1, 'person'),
      msg('b', 2, 'person'),
      msg('b1', 3, 'agent', { thread_root_id: 'b' }),
      msg('a1', 4, 'agent', { thread_root_id: 'a', session_id: 'w-a' }),
      msg('a2', 5, 'agent', { thread_root_id: 'a' }),
      msg('p', 6, 'agent', { session_id: 'sess-9' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(kinds(items)).toEqual(['person:dm:a', 'person:dm:b', 'bot:dm:b1', 'bot:dm:a1', 'bot:dm:a2', 'bot:dm:p']);
    expect(items[3]).toMatchObject({ workSessionId: 'w-a' });
    expect(items[5]).toMatchObject({ workSessionId: 'sess-9' });
  });

  test('an answer names its question only when another question came after it, and only once', () => {
    const messages = [
      msg('a', 1, 'person', { text: 'Build a **website**\nfor Acme Labs' }),
      msg('b', 2, 'person', { text: 'What day is it?' }),
      msg('b1', 3, 'agent', { thread_root_id: 'b' }),
      msg('a1', 4, 'agent', { thread_root_id: 'a' }),
      msg('c', 5, 'person'),
      // The same work speaks again after a newer question: its first post already said what it is.
      msg('a2', 6, 'agent', { thread_root_id: 'a' }),
      msg('c1', 7, 'agent', { thread_root_id: 'c' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(answers(items, 'b1')).toBeNull();
    expect(answers(items, 'a1')).toEqual({ rootId: 'a', text: 'Build a website for Acme Labs' });
    expect(answers(items, 'a2')).toBeNull();
    expect(answers(items, 'c1')).toBeNull();
  });

  test('a person reply in a thread names the message it follows, unless that thread is right above', () => {
    const messages = [
      msg('a', 1, 'person'),
      msg('a1', 2, 'agent', { thread_root_id: 'a', text: 'Draft ready' }),
      msg('near', 3, 'person', { thread_root_id: 'a' }),
      msg('b', 4, 'person'),
      msg('far', 5, 'person', { thread_root_id: 'a' }),
      msg('a2', 6, 'agent', { thread_root_id: 'a' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(answers(items, 'near')).toBeNull();
    expect(answers(items, 'b')).toBeNull();
    expect(answers(items, 'far')).toEqual({ rootId: 'a', text: 'near text' });
    expect(answers(items, 'a2')).toBeNull();
  });

  test('the working row stays while the worker runs, after an answer too, and stands last', () => {
    const messages = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' })];
    const items = chatTimeline({ messages, workers: [worker('a', 'running', 's-a')], now: later });
    expect(items.at(-1)).toEqual({ kind: 'working', key: 'working', at: at(2), rootId: 'a', sessionId: 's-a' });
    expect(kinds(chatTimeline({ messages, workers: [worker('a', 'done')], now: later }))).toEqual(['person:dm:a', 'bot:dm:a1']);
  });

  test('a message with no answer yet works for PENDING_WORK_MS, a follow-up too, before its worker is listed', () => {
    expect(PENDING_WORK_MS).toBe(120_000);
    const messages = [msg('a', 1, 'person')];
    expect(chatTimeline({ messages, now: T0 + 2_000 })[1]).toMatchObject({ kind: 'working', sessionId: null });
    expect(chatTimeline({ messages, now: T0 + 1_000 + PENDING_WORK_MS + 1 })).toHaveLength(1);
    const followUp = [...messages, msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('f', 30, 'person', { thread_root_id: 'a' })];
    expect(kinds(chatTimeline({ messages: followUp, now: T0 + 40_000 })).at(-1)).toBe('working:working');
    expect(anyThreadWaits(followUp, T0 + 40_000)).toBe(true);
    expect(anyThreadWaits(followUp.slice(0, 2), T0 + 3_000)).toBe(false);
  });

  test('many things at work are one working row: the running thread written to last, then one that waits, then a session', () => {
    const messages = [msg('a', 1, 'person'), msg('b', 2, 'person'), msg('c', 3, 'person')];
    const row = (input: Partial<Parameters<typeof chatTimeline>[0]>) => {
      const items = chatTimeline({ messages, now: later, ...input }).filter((item) => item.kind === 'working');
      expect(items.length).toBeLessThanOrEqual(1);
      return items[0];
    };
    expect(row({ now: T0 + 4_000 })).toMatchObject({ rootId: 'c', sessionId: null });
    // A running worker says what it does, so it wins over a message that still waits for one.
    expect(row({ now: T0 + 4_000, workers: [worker('a', 'running', 's-a'), worker('b', 'running', 's-b')] })).toMatchObject({ rootId: 'b', sessionId: 's-b' });
    const followUp = [...messages, msg('f', 9, 'person', { thread_root_id: 'a' })];
    expect(row({ messages: followUp, workers: [worker('b', 'running', 's-b'), worker('a', 'running', 's-a')] })).toMatchObject({ rootId: 'a', sessionId: 's-a' });
    const run = (id: string, title: string) => ({ run_id: id, session_id: `s-${id}`, title, created_at: at(4) });
    expect(row({ background: [run('new', 'Build the launch page. It has three sections.')] })).toEqual({ kind: 'working', key: 'working', at: at(3), rootId: null, sessionId: null, about: 'Build the launch page' });
    // One thing is a line; more than one is the list: running threads, the Agent's sessions, then who waits, in the server's order.
    expect(row({ workers: [worker('b', 'running', 's-b')] })).not.toHaveProperty('tasks');
    const list = row({ workers: [worker('b', 'running', 's-b')], background: [run('new', 'Draft the post')], waitingRoots: ['c', 'a', 'b'] });
    expect(list?.kind === 'working' && list.tasks).toEqual([
      { key: 'b', title: 'b text', state: 'working', since: at(2), rootId: 'b', sessionId: 's-b' },
      { key: 'new', title: 'Draft the post', state: 'working', since: at(4), rootId: null, sessionId: 's-new' },
      { key: 'c', title: 'c text', state: 'waiting', since: at(3), rootId: 'c', sessionId: null },
      { key: 'a', title: 'a text', state: 'waiting', since: at(1), rootId: 'a', sessionId: null },
    ]);
    expect(row({})).toBeUndefined();
  });

  test('a thread the server still holds in line shows past PENDING_WORK_MS, and says it waits only once that takes long', () => {
    const messages = [msg('a', 1, 'person')];
    expect(chatTimeline({ messages, waitingRoots: ['a'], now: T0 + 3_000 })[1]).not.toHaveProperty('waiting');
    expect(chatTimeline({ messages, waitingRoots: ['a'], now: T0 + PENDING_WORK_MS * 10 })[1]).toMatchObject({ kind: 'working', rootId: 'a', waiting: true });
  });

  test("a thread's notice is its failure row while it is the last word, and goes once the Agent works or answers", () => {
    const messages = [msg('a', 1, 'person'), msg('n', 2, 'agent', { source: 'notice', thread_root_id: 'a', text: 'Could not start' })];
    expect(chatTimeline({ messages, now: later })[1]).toEqual({ kind: 'notice', key: 'dm:n', at: at(2), text: 'Could not start', failure: true });
    expect(kinds(chatTimeline({ messages: [...messages, msg('r', 3, 'agent', { thread_root_id: 'a' })], now: later }))).toEqual(['person:dm:a', 'bot:dm:r']);
    expect(kinds(chatTimeline({ messages, workers: [worker('a', 'running')], now: later }))).toEqual(['person:dm:a', 'working:working']);
  });

  test('a top-level notice is a quiet centred row', () => {
    const items = chatTimeline({ messages: [msg('n', 1, 'agent', { source: 'notice', text: 'Agent restarted' })], now: later });
    expect(items).toEqual([{ kind: 'notice', key: 'dm:n', at: at(1), text: 'Agent restarted' }]);
  });

  test('a reply whose root is on an older page still shows, and its running thread works', () => {
    const items = chatTimeline({ messages: [msg('r', 5, 'agent', { thread_root_id: 'old' })], workers: [worker('old', 'running', 's')], now: later });
    expect(kinds(items)).toEqual(['bot:dm:r', 'working:working']);
  });

  test('two posts and the working row are one run of the Agent', () => {
    const messages = [msg('a', 1, 'person'), msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('r2', 3, 'agent', { thread_root_id: 'a' })];
    const groups = conversationRows(chatTimeline({ messages, workers: [worker('a', 'running')], now: later })).filter((row) => row.type === 'group');
    expect(groups.map((row) => (row.type === 'group' ? row.items.map((item) => item.kind) : null))).toEqual([['person'], ['bot', 'bot', 'working']]);
  });
});

describe('runPartCorners', () => {
  const post = (key: string, extra: Partial<Extract<ConversationItem, { kind: 'bot' }>> = {}): ConversationItem => ({ kind: 'bot', key, text: key, at: at(1), streaming: false, post: 'stored', ...extra });

  test('text bubbles and the cards under them join as one stack, on the speaker side only', () => {
    const files = [{ path: '/a/deck.pdf', kind: 'file' }, { path: '/a/deck.pptx', kind: 'file' }, { path: '/a/deck.pdf', kind: 'file' }];
    expect(runPartCorners([post('one'), post('two', { files })], 'start')).toEqual([
      ['rounded-2xl rounded-bl-md'],
      // Its bubble, then one card per file: the repeated path is one card.
      ['rounded-2xl rounded-l-md', 'rounded-2xl rounded-l-md', 'rounded-2xl rounded-tl-md'],
    ]);
    expect(runPartCorners([post('one')], 'start')).toEqual([['rounded-2xl']]);
  });

  test('a line above or below a bubble ends the stack: what it answers, a failed send, the working row', () => {
    const named = post('two', { answers: { rootId: 'a', text: 'a text' } });
    const working: ConversationItem = { kind: 'working', key: 'w', at: at(1), rootId: 'a', sessionId: null };
    expect(runPartCorners([post('one'), named, working], 'start')).toEqual([['rounded-2xl'], ['rounded-2xl'], []]);
    const person = (key: string, unsent?: null): ConversationItem => ({ kind: 'person', key, text: key, at: at(1), sender: null, ...(unsent === null ? { unsent } : {}) });
    expect(runPartCorners([person('a'), person('b', null), person('c')], 'end')).toEqual([['rounded-2xl rounded-br-md'], ['rounded-2xl rounded-tr-md'], ['rounded-2xl']]);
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
