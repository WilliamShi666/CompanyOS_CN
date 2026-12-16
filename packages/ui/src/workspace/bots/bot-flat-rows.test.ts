import { describe, expect, test } from 'bun:test';

import type { ConversationItem } from './bot-conversation-items';
import { flatRows } from './bot-flat-rows';

const T0 = Date.parse('2026-12-14T10:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const person = (key: string, minutes: number, user = 'u1'): ConversationItem => ({ kind: 'person', key, text: key, at: at(minutes), sender: { id: user, name: '' } });
const agent = (key: string, minutes: number, name = 'writer'): ConversationItem => ({ kind: 'bot', key, text: key, at: at(minutes), streaming: false, post: 'stored', agentName: name });
const thread = (key: string, minutes: number): ConversationItem => ({
  kind: 'thread',
  key,
  at: at(minutes),
  thread: { rootId: key, replies: 1, more: false, lastAt: null, working: false, failed: null, unsent: false },
});
const shape = (rows: ReturnType<typeof flatRows>) =>
  rows.map((row) => (row.type === 'item' ? `${row.key}${row.head ? '*' : ''}${row.thread ? `+${row.thread.rootId}` : ''}` : row.type));

describe('flatRows', () => {
  test('a day line opens the timeline; the first message of an author heads its run', () => {
    expect(shape(flatRows([person('a', 0), agent('b', 1)]))).toEqual(['day', 'a*', 'b*']);
  });

  test('the same author within 5 minutes continues the run; 5 minutes or more heads a new one', () => {
    expect(shape(flatRows([person('a', 0), person('b', 4), person('c', 9)]))).toEqual(['day', 'a*', 'b', 'c*']);
  });

  test('another person, or another agent, heads a run of their own', () => {
    expect(shape(flatRows([person('a', 0), person('b', 1, 'u2'), agent('c', 2), agent('d', 3, 'analyst')]))).toEqual(['day', 'a*', 'b*', 'c*', 'd*']);
  });

  test("a thread summary rides on its message's row and keeps the author's run going", () => {
    expect(shape(flatRows([person('a', 0), thread('t', 0), person('b', 1)]))).toEqual(['day', 'a*+t', 'b']);
  });

  test('a new day draws its line and heads the next message', () => {
    const late = new Date(T0);
    late.setHours(23, 58, 0, 0);
    const next = new Date(late.getTime() + 4 * 60_000);
    const items: ConversationItem[] = [
      { kind: 'person', key: 'a', text: 'a', at: late.toISOString(), sender: { id: 'u1', name: '' } },
      { kind: 'person', key: 'b', text: 'b', at: next.toISOString(), sender: { id: 'u1', name: '' } },
    ];
    expect(shape(flatRows(items))).toEqual(['day', 'a*', 'day', 'b*']);
  });

  test('in a thread panel the replies line follows the root, and the first reply heads its run', () => {
    expect(shape(flatRows([person('root', 0), person('r1', 1), agent('r2', 2)], { repliesAfter: 'root' }))).toEqual(['day', 'root*', 'replies', 'r1*', 'r2*']);
  });
});
