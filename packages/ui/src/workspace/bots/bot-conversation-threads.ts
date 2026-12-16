import type { BotChatWorker, BotMessage } from '@kortix/sdk';

import { dmItem, dmKey } from './bot-conversation-dm';
import { messageTime, type ConversationItem, type ThreadSummary } from './bot-conversation-items';

/**
 * A threaded Agent chat (`BotChat.workers` present), drawn from its stored
 * messages only. No session is mounted for it:
 *
 *   timeline  each top-level message (`thread_root_id` null), oldest first,
 *             then the Agent's first answer in its thread as a post (or its
 *             working row, or the notice it failed with), then one link to
 *             the rest of the thread (`ThreadSummary`).
 *   thread    one thread: its root, then every reply, oldest first.
 *
 * A `notice` message is a quiet line, never a bubble. An Agent post names the
 * session that wrote it (`workSessionId`): "View work" opens it. Pure.
 */

/**
 * How long a person's message with no answer yet counts as "working" (ms):
 * it bridges a send and the chat read that lists its worker, a reload, and a
 * worker that waits for capacity. The same window as mobile (`AWAIT_REPLY_MS`).
 */
export const PENDING_WORK_MS = 120_000;

/** The roots whose worker runs now. */
export function runningRoots(workers: readonly BotChatWorker[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const worker of workers ?? []) if (worker.status === 'running' && worker.thread_root_id) out.add(worker.thread_root_id);
  return out;
}

/** The session of a thread's worker: the running one first, else the newest (`workers` lists running first). */
export function threadWorker(workers: readonly BotChatWorker[] | undefined, rootId: string): BotChatWorker | null {
  return (workers ?? []).find((worker) => worker.thread_root_id === rootId) ?? null;
}

/** One stored message as a row of the threaded chat. */
export function threadedItem(message: BotMessage): ConversationItem {
  if (message.source === 'notice') return { kind: 'notice', key: dmKey(message.message_id), at: messageTime(message.created_at), text: message.text };
  const item = dmItem(message);
  if (item.kind === 'bot' && message.session_id) return { ...item, workSessionId: message.session_id };
  return item;
}

/**
 * A thread waits on the Agent: its newest message is a person's, less than
 * `PENDING_WORK_MS` old. Any person's, not only this view's: after a reload,
 * or for another member's send, the thread still reads as working.
 */
export function threadWaits(replies: readonly BotMessage[], root: BotMessage, now: number, addressedOnly = false): boolean {
  const newest = replies[replies.length - 1] ?? root;
  if (newest.author !== 'person' || newest.source === 'notice') return false;
  // A channel: a thread where nobody addressed an agent wakes nobody, so nothing works on it.
  if (addressedOnly && !threadAddressed(root, replies)) return false;
  const at = Date.parse(newest.created_at);
  return Number.isFinite(at) && now - at < PENDING_WORK_MS;
}

/**
 * A channel's thread addressed an agent: a person's message in it names one
 * (`agent_name`), or an agent already wrote in it. Pure.
 */
export function threadAddressed(root: BotMessage, replies: readonly BotMessage[]): boolean {
  return [root, ...replies].some((message) => (message.author === 'person' && !!message.agent_name) || (message.author === 'agent' && message.source !== 'notice'));
}

/** Some thread of `messages` waits on the Agent (`threadWaits`): the chat keeps reading until it answers. */
export function anyThreadWaits(messages: readonly BotMessage[], now: number, addressedOnly = false): boolean {
  const replies = repliesByRoot(messages);
  for (const message of messages) {
    if (message.thread_root_id) continue;
    if (threadWaits(replies.get(message.message_id) ?? [], message, now, addressedOnly)) return true;
  }
  return false;
}

export interface ThreadedTimelineInput {
  /** The chat's stored messages read so far (every thread), oldest first (`useBotMessages`). */
  messages: readonly BotMessage[];
  /** `BotChat.workers`. */
  workers?: readonly BotChatWorker[];
  /** The roots with a reply of this view that did not send: their summary says "Not sent". */
  unsentRoots?: ReadonlySet<string>;
  /** Now (ms): `PENDING_WORK_MS` is measured against it. */
  now: number;
  /** A channel: only a thread that addressed an agent waits on one (`threadAddressed`). */
  addressedOnly?: boolean;
  /**
   * A channel drawn as Slack draws one: each top-level message alone, and its
   * whole thread (every reply, the agent's answer too) behind one summary row
   * (`collapsedSummary`). No `working` or failure row in the timeline: the
   * summary says it.
   */
  collapsed?: boolean;
}

/** The replies of each thread in `messages`, by root id, oldest first. */
export function repliesByRoot(messages: readonly BotMessage[]): Map<string, BotMessage[]> {
  const out = new Map<string, BotMessage[]>();
  for (const message of messages) {
    const root = message.thread_root_id;
    if (!root) continue;
    const list = out.get(root);
    if (list) list.push(message);
    else out.set(root, [message]);
  }
  return out;
}

/** The Agent's first answer in a thread: its first post that is not a notice. -1 while there is none. */
export function firstAnswerIndex(replies: readonly BotMessage[]): number {
  return replies.findIndex((message) => message.author === 'agent' && message.source !== 'notice');
}

/**
 * The link to the rest of the thread under `root`, past what the timeline
 * shows of it (`answer`: the index in `replies` of the first answer the
 * timeline draws as a post, -1 for none). Null when there is nothing more to open: no further
 * reply, no follow-up the worker answers now, no failure and no unsent reply.
 * A notice is never counted as a reply; one that ends the thread while nothing
 * works is its `failed` state (`failedShown`: the timeline already draws it
 * as the answer's row, so the link does not repeat it). Pure.
 */
export function threadSummary(
  root: BotMessage,
  replies: readonly BotMessage[],
  answer: number,
  running: ReadonlySet<string>,
  now: number,
  { unsent = false, failedShown = false, addressedOnly = false }: { unsent?: boolean; failedShown?: boolean; addressedOnly?: boolean } = {},
): ThreadSummary | null {
  const answered = root.author === 'agent' || answer >= 0;
  // Before the first answer, the timeline's `working` row says it: the link only carries a follow-up's work.
  const working = answered && (running.has(root.message_id) || threadWaits(replies, root, now, addressedOnly));
  const rest = replies.filter((_, index) => index !== answer);
  const counted = rest.filter((message) => message.source !== 'notice');
  const newest = replies[replies.length - 1];
  const failed = !working && !failedShown && !running.has(root.message_id) && newest?.source === 'notice' ? newest.text : null;
  if (counted.length === 0 && !working && failed === null && !unsent) return null;
  const last = rest[rest.length - 1];
  return {
    rootId: root.message_id,
    replies: counted.length,
    more: root.author !== 'agent',
    lastAt: last ? messageTime(last.created_at) : null,
    working,
    failed,
    unsent,
  };
}

/**
 * The main timeline, one thread after another: each top-level message, then
 * on the Agent's side what answers it.
 *
 *   answered   the Agent's first reply, drawn as its post; then, when the
 *              thread holds more, one link to it (`threadSummary`).
 *   working    no answer yet and the worker runs (or the message waits,
 *              `threadWaits`): a `working` row where the answer will stand.
 *   failed     no answer and the thread ended on a notice: that notice, as
 *              a failure row where the answer would stand.
 *
 * An Agent's own top-level post carries the link to its replies. A reply
 * whose root is not read yet (an older page) waits for that page. Pure.
 */
export function threadedTimeline({ messages, workers, unsentRoots, now, addressedOnly = false, collapsed = false }: ThreadedTimelineInput): ConversationItem[] {
  const running = runningRoots(workers);
  const replies = repliesByRoot(messages);
  const out: ConversationItem[] = [];
  for (const message of messages) {
    if (message.thread_root_id) continue;
    const item = threadedItem(message);
    out.push(item);
    if (item.kind !== 'person' && item.kind !== 'bot') continue;
    const id = message.message_id;
    const list = replies.get(id) ?? [];
    const unsent = unsentRoots?.has(id) ?? false;
    if (collapsed) {
      const thread = collapsedSummary(message, list, running, now, { workers, unsent, addressedOnly });
      if (thread) out.push({ kind: 'thread', key: `thread:${id}`, at: item.at, thread });
      continue;
    }
    let answer = -1;
    let failedShown = false;
    let at = item.at;
    if (item.kind === 'person') {
      answer = firstAnswerIndex(list);
      if (answer >= 0) {
        const post = threadedItem(list[answer]!);
        out.push(post);
        at = post.at;
      } else if (running.has(id) || threadWaits(list, message, now, addressedOnly)) {
        out.push({ kind: 'working', key: `working:${id}`, at, rootId: id, sessionId: runningWorker(workers, id) });
      } else {
        const newest = list[list.length - 1];
        if (newest?.source === 'notice') {
          out.push({ kind: 'notice', key: dmKey(newest.message_id), at: messageTime(newest.created_at), text: newest.text, failure: true });
          failedShown = true;
          at = messageTime(newest.created_at);
        }
      }
    }
    const thread = threadSummary(message, list, answer, running, now, { unsent, failedShown, addressedOnly });
    // The link keeps the time of the row above it: a later reply's time would split the thread with a time line.
    if (thread) out.push({ kind: 'thread', key: `thread:${id}`, at, thread });
  }
  return out;
}

/**
 * The summary row under a top-level message of a collapsed timeline: every
 * reply counted (notices are not), the newest one's time, who replied
 * (`repliers`), the agent that answers the thread (`agent`), and whether it
 * works now. Null when the thread holds nothing to open: no reply, no work,
 * no failure and no unsent reply. Pure.
 */
export function collapsedSummary(
  root: BotMessage,
  replies: readonly BotMessage[],
  running: ReadonlySet<string>,
  now: number,
  { workers, unsent = false, addressedOnly = false }: { workers?: readonly BotChatWorker[]; unsent?: boolean; addressedOnly?: boolean } = {},
): ThreadSummary | null {
  const working = running.has(root.message_id) || threadWaits(replies, root, now, addressedOnly);
  const counted = replies.filter((message) => message.source !== 'notice');
  const newest = replies[replies.length - 1];
  const failed = !working && newest?.source === 'notice' ? newest.text : null;
  if (counted.length === 0 && !working && failed === null && !unsent) return null;
  const last = counted[counted.length - 1];
  const agent = threadAgentName(root, replies, workers);
  return {
    rootId: root.message_id,
    replies: counted.length,
    more: false,
    lastAt: last ? messageTime(last.created_at) : null,
    working,
    failed,
    unsent,
    repliers: repliersOf(counted),
    ...(agent ? { agent } : {}),
  };
}

/** The agent of a channel's thread: its worker's, else the one its root addressed, else the first that answered. */
function threadAgentName(root: BotMessage, replies: readonly BotMessage[], workers: readonly BotChatWorker[] | undefined): string | null {
  const worker = threadWorker(workers, root.message_id) as (BotChatWorker & { agent_name?: string }) | null;
  if (worker?.agent_name) return worker.agent_name;
  if (root.agent_name) return root.agent_name;
  return replies.find((message) => message.author === 'agent' && message.agent_name)?.agent_name ?? null;
}

/** Who replied in a thread, first reply first, each once: `a:<agent>` or `p:<user_id>`, joined with commas (a primitive, as rows compare). */
function repliersOf(replies: readonly BotMessage[]): string {
  const keys = replies.map((message) => (message.author === 'agent' ? `a:${message.agent_name ?? ''}` : `p:${message.user_id ?? ''}`));
  return [...new Set(keys)].join(',');
}

/** The running worker's session of a thread; null while the chat lists none. */
function runningWorker(workers: readonly BotChatWorker[] | undefined, rootId: string): string | null {
  return (workers ?? []).find((worker) => worker.thread_root_id === rootId && worker.status === 'running')?.session_id ?? null;
}

/**
 * One thread: its root and its replies, oldest first, from the thread's own
 * read and the whole chat's read joined (each message once, by `seq`): a
 * reply sent from the main view shows before the thread's read answers. Pure.
 */
export function threadMessages(rootId: string, ...reads: readonly (readonly BotMessage[])[]): BotMessage[] {
  const byId = new Map<string, BotMessage>();
  for (const read of reads)
    for (const message of read) if (message.message_id === rootId || message.thread_root_id === rootId) byId.set(message.message_id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** The thread's rows: the root, then each reply. Pure. */
export function threadItems(messages: readonly BotMessage[]): ConversationItem[] {
  return messages.map(threadedItem);
}
