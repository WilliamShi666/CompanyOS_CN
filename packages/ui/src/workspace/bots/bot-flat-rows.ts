import { GROUP_GAP_MS, messageTime, type ConversationItem, type ThreadSummary } from './bot-conversation-items';

/**
 * A channel drawn as Slack draws one (`ThreadedSource.layout: 'flat'`): every
 * message on the left, one under the other, no bubbles. Pure.
 *
 *   day      the line that opens each day: "Today", "Yesterday", a date
 *   item     one item; `head`: a message that opens its author's run (avatar,
 *            name, time). A message of the same author within `GROUP_GAP_MS`
 *            of their previous one continues the run (`head: false`). The
 *            summary of the message's thread rides on its row (`thread`), so
 *            the row's hover and actions cover it.
 *   replies  a thread panel's "N replies" line, after the root (`repliesAfter`)
 */
export type FlatRow =
  | { type: 'day'; key: string; at: string }
  | { type: 'item'; key: string; item: ConversationItem; head: boolean; thread?: ThreadSummary }
  | { type: 'replies'; key: string };

/** Who wrote a message: `p:<user_id>` for a person, `a:<agent>` for an agent. Null: no message. */
export function flatAuthorKey(item: ConversationItem): string | null {
  if (item.kind === 'person') return `p:${item.sender?.id ?? ''}`;
  if (item.kind === 'bot') return `a:${item.agentName ?? ''}`;
  return null;
}

const dayOf = (at: string) => new Date(messageTime(at)).toDateString();

/**
 * The items as flat rows: a day line where the day changes, and each item
 * with its `head`. A thread summary joins the row of the message above it,
 * and keeps its author's run going; a notice, a working line or a day line
 * ends it. `repliesAfter`: the
 * key of a thread's root, after which the "N replies" line stands and the
 * next reply opens a run of its own. Pure.
 */
export function flatRows(items: readonly ConversationItem[], { repliesAfter }: { repliesAfter?: string } = {}): FlatRow[] {
  const rows: FlatRow[] = [];
  let day: string | null = null;
  let prev: { author: string; at: number } | null = null;
  for (const item of items) {
    const itemDay = dayOf(item.at);
    if (itemDay !== day) {
      rows.push({ type: 'day', key: `day:${item.key}`, at: item.at });
      day = itemDay;
      prev = null;
    }
    const author = flatAuthorKey(item);
    const last = rows[rows.length - 1];
    if (item.kind === 'thread' && last?.type === 'item' && !last.thread && flatAuthorKey(last.item) !== null) {
      last.thread = item.thread;
      continue;
    }
    if (author === null) {
      rows.push({ type: 'item', key: item.key, item, head: false });
      if (item.kind !== 'thread') prev = null;
      continue;
    }
    const at = Date.parse(messageTime(item.at));
    const head = !prev || prev.author !== author || !Number.isFinite(at) || at - prev.at >= GROUP_GAP_MS;
    rows.push({ type: 'item', key: item.key, item, head });
    prev = { author, at };
    if (item.key === repliesAfter) {
      rows.push({ type: 'replies', key: 'replies-line' });
      prev = null;
    }
  }
  return rows;
}
