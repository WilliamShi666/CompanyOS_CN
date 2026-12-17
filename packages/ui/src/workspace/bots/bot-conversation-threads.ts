import { parseArtifactUrl, type BotChatWorker, type BotMessage, type BotRun } from '@kortix/sdk';

import { markdownToPlainText } from '../spaces/space-timeline';
import { messageArtifactUrls } from './bot-artifacts';
import { dmItem, dmKey } from './bot-conversation-dm';
import { messageTime, parseReply, postWords, replyExcerpt, taskTitle, type ConversationItem } from './bot-conversation-items';

/**
 * A threaded Agent chat (`BotChat.workers` present), drawn from its stored
 * messages only. No session is mounted for it:
 * every message and every post, whatever its thread, in the order they landed,
 * then what works now (`chatTimeline`).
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

/** One stored message as a row of the threaded chat. */
export function threadedItem(message: BotMessage): ConversationItem {
  if (message.source === 'notice') return { kind: 'notice', key: dmKey(message.message_id), at: messageTime(message.created_at), text: message.text };
  const item = dmItem(message);
  if (item.kind === 'bot' && message.session_id) return { ...item, workSessionId: message.session_id };
  return item;
}

/**
 * Messages as rows, oldest first, where an artifact link draws no second card:
 * the Agent posts a document, then its closing reply links to it again. The
 * link stays in the text. A person's message starts over, so an answer to a
 * new ask shows its artifact, and one a post hands over always shows. Pure.
 */
export function threadedItems(messages: readonly BotMessage[]): ConversationItem[] {
  const shownIn = new Map<string, Set<string>>();
  return messages.map((message) => {
    const item = threadedItem(message);
    const thread = message.thread_root_id ?? message.message_id;
    if (message.author === 'person') shownIn.delete(thread);
    if (item.kind !== 'bot' || !item.artifacts?.length) return item;
    const shown = shownIn.get(thread) ?? new Set<string>();
    shownIn.set(thread, shown);
    const idOf = (url: string) => parseArtifactUrl(url)?.artifactId.toLowerCase() ?? url;
    const handedOver = new Set(messageArtifactUrls({ text: '', artifacts: message.artifacts }).map(idOf));
    const artifacts = item.artifacts.filter((url) => handedOver.has(idOf(url)) || !shown.has(idOf(url)));
    for (const url of artifacts) shown.add(idOf(url));
    return artifacts.length === item.artifacts.length ? item : { ...item, artifacts: artifacts.length > 0 ? artifacts : undefined };
  });
}

/**
 * A thread waits on the Agent: its newest message is a person's, less than
 * `PENDING_WORK_MS` old. Any person's, not only this view's: after a reload,
 * or for another member's send, the thread still reads as working.
 */
export function threadWaits(replies: readonly BotMessage[], root: BotMessage, now: number): boolean {
  const newest = replies[replies.length - 1] ?? root;
  if (newest.author !== 'person' || newest.source === 'notice') return false;
  const at = Date.parse(newest.created_at);
  return Number.isFinite(at) && now - at < PENDING_WORK_MS;
}

/** Some thread of `messages` waits on the Agent (`threadWaits`): the chat keeps reading until it answers. */
export function anyThreadWaits(messages: readonly BotMessage[], now: number): boolean {
  const replies = repliesByRoot(messages);
  for (const message of messages) {
    if (message.thread_root_id) continue;
    if (threadWaits(replies.get(message.message_id) ?? [], message, now)) return true;
  }
  return false;
}

/** A thread with no worker this long after its last ask says its start takes longer than usual; a shorter wait is a normal start (ms). */
export const START_GRACE_MS = 15_000;

export interface ChatTimelineInput {
  /** The chat's stored messages read so far (every thread), oldest first (`useBotMessages`). */
  messages: readonly BotMessage[];
  /** `BotChat.workers`. */
  workers?: readonly BotChatWorker[];
  /** `BotChat.waiting_thread_root_ids`: the threads with no worker yet, the first in line first. */
  waitingRoots?: readonly string[];
  /** Now (ms): `PENDING_WORK_MS` is measured against it. */
  now: number;
  /** Sessions the Agent started that run now (its `child` runs), newest first. */
  background?: readonly Pick<BotRun, 'run_id' | 'title' | 'session_id' | 'created_at' | 'steps'>[];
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

/** How much of a message a quote line names it by (characters): it shows one line. */
const ABOUT_MAX = 120;

/** A message in one plain line, to name what a post answers. */
function aboutText(message: BotMessage): string {
  return replyExcerpt(markdownToPlainText(postWords(parseReply(message.text).text)).replace(/\s+/g, ' '), ABOUT_MAX);
}

/**
 * The 1:1 chat as one conversation: every message and every Agent post in the
 * order they landed, whatever thread each belongs to.
 *
 *   quote     a message that does not follow what it answers names it
 *             (`answers`). An Agent post: when another question was asked
 *             after the one it answers, or it stands under the answer to
 *             another one, and it is that question's first post; a later
 *             post of the same work speaks for itself. A person's
 *             reply in a thread: when the message above is of another thread.
 *   notice    a thread's notice (it could not start, it stopped) shows while
 *             it is the thread's last word; an answer after it replaces it.
 *   working   last, ONE row however many things work, never a list of
 *             threads or sessions: the running thread written to last, else
 *             the thread that waits, else the newest session the Agent
 *             started that still runs (`background`), by its title, with its
 *             plan (`steps`). A thread with no worker `START_GRACE_MS` after
 *             its last ask is `slowStart`. How many things work is the page
 *             header's count, not this row's.
 *
 * Pure.
 */
export function chatTimeline({ messages, workers, waitingRoots = [], now, background = [] }: ChatTimelineInput): ConversationItem[] {
  const running = runningRoots(workers);
  const replies = repliesByRoot(messages);
  // The session of each thread, the newest run of it: a person's message opens the work it started.
  const sessionOf = new Map<string, string>();
  for (const worker of workers ?? []) if (worker.thread_root_id && worker.session_id && !sessionOf.has(worker.thread_root_id)) sessionOf.set(worker.thread_root_id, worker.session_id);
  const threadOf = (message: BotMessage) => message.thread_root_id ?? message.message_id;
  const out: ConversationItem[] = [];
  /** The newest message of each thread so far, and the newest person message: what the next one is read against. */
  const newestOf = new Map<string, BotMessage>();
  let newestAsk: BotMessage | null = null;
  let above: BotMessage | null = null;
  const items = threadedItems(messages);
  for (const [index, message] of messages.entries()) {
    const thread = threadOf(message);
    const read = items[index]!;
    const session = read.kind === 'person' ? sessionOf.get(thread) : undefined;
    const item = session && read.kind === 'person' ? { ...read, workSessionId: session } : read;
    if (item.kind === 'notice') {
      if (!message.thread_root_id) out.push(item);
      else if (!running.has(thread) && replies.get(thread)?.at(-1) === message) out.push({ ...item, failure: true });
      continue;
    }
    const before = newestOf.get(thread);
    const apart =
      message.author === 'agent'
        ? before?.author === 'person' && (before !== newestAsk || above !== before)
        : // A reply that quotes its message says so itself.
          before !== undefined && above !== null && threadOf(above) !== thread && !parseReply(message.text).quote;
    const about = apart && before ? aboutText(before) : '';
    out.push(about && (item.kind === 'person' || item.kind === 'bot') ? { ...item, answers: { rootId: thread, messageId: before!.message_id, text: about } } : item);
    newestOf.set(thread, message);
    if (message.author === 'person') newestAsk = message;
    above = message;
  }

  const lastWritten = (threads: Iterable<string>) =>
    [...threads].reduce<string | null>((best, id) => (best === null || (newestOf.get(id)?.seq ?? -1) > (newestOf.get(best)?.seq ?? -1) ? id : best), null);
  const rootsById = new Map(messages.filter((message) => !message.thread_root_id).map((root) => [root.message_id, root]));
  // The server's line, then what it has not listed yet: a message just sent, or a reply a worker is about to take.
  const waiting = new Set(waitingRoots.filter((id) => !running.has(id)));
  for (const [id, root] of rootsById) if (!running.has(id) && threadWaits(replies.get(id) ?? [], root, now)) waiting.add(id);
  // The newest message's time: work that goes on is no quiet gap, so it starts no time line of its own.
  const at = out.at(-1)?.at ?? new Date(now).toISOString();
  const rootId = lastWritten(running) ?? lastWritten(waiting);
  const started = rootId === null ? background[0] : undefined;
  if (rootId === null && !started) return out;
  // One key for the row: it stays in place when what it shows changes.
  const row = { kind: 'working' as const, key: 'working', at, rootId, sessionId: rootId === null ? null : runningWorker(workers, rootId) };
  if (started) {
    const steps = started.steps ?? [];
    out.push({ ...row, about: taskTitle(started.title), ...(steps.length > 0 ? { steps } : {}) });
  } else if (rootId !== null && startIsSlow(rootId, { replies, root: rootsById.get(rootId), workers, now })) out.push({ ...row, slowStart: true });
  else out.push(row);
  return out;
}

/**
 * A start takes seconds: a thread whose start takes longer says so. True when
 * the thread has no worker (no `workers` row of any state) `START_GRACE_MS`
 * after its last ask. A worker that ran before and resumes is no slow start.
 */
function startIsSlow(
  rootId: string,
  { replies, root, workers, now }: { replies: Map<string, BotMessage[]>; root: BotMessage | undefined; workers: readonly BotChatWorker[] | undefined; now: number },
): boolean {
  if ((workers ?? []).some((worker) => worker.thread_root_id === rootId)) return false;
  const asked = Date.parse((replies.get(rootId)?.findLast((reply) => reply.author === 'person') ?? root)?.created_at ?? '');
  return Number.isFinite(asked) && now - asked > START_GRACE_MS;
}

/** The running worker's session of a thread; null while the chat lists none. */
function runningWorker(workers: readonly BotChatWorker[] | undefined, rootId: string): string | null {
  return (workers ?? []).find((worker) => worker.thread_root_id === rootId && worker.status === 'running')?.session_id ?? null;
}
