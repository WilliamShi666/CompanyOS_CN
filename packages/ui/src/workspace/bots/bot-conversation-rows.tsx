'use client';

import type { BotRun, BotTask, ToolCallBlock } from '@kortix/sdk';
import { useBotTasks, useBotThreadLiveReply, usePrefetchBotTask, useWorkspaceSession, type KortixSendError } from '@kortix/sdk/react';
import { BellSimpleIcon, GlobeSimpleIcon, XCircleIcon } from '@phosphor-icons/react';
import { Fragment, memo, useEffect, useMemo, useRef, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { useSessionIds } from '../../providers/session-ids';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { Bubble, BubbleContent } from '../../primitives/bubble';
import { Button, buttonVariants } from '../../primitives/button';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '../../primitives/item';
import { Dotm3x3_19 } from '../../primitives/dot-matrix/dotm-3x3-19';
import { STATUS_TEXT } from '../../primitives/status';
import { useUiPathname, useUiShallowNavigate } from '../../providers/ui-provider';
import { TurnErrorDisplay } from '../../session/status/session-error-banner';
import { SessionBusyIndicator } from '../../session/status/session-busy-indicator';
import { ShowGroupRenderer } from '../../session/tool/show-group-renderer';
import { ToolPartRenderer } from '../../session/tool/tool-part-renderer';
import '../../session/tool/tools/register';
import { parseFileReferences } from '../../session/thread/message-parsing';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { ThrottledMarkdown } from '../../session/turn/throttled-markdown';
import { MessageAttachments, normalizeAttachments } from '../../session/turn/user-message';
import { bubbleCorners, messageTime, parseReply, runCorners, sendFailureIsTransient, taskTitle, type ConversationItem, type ConversationRow, type ThreadSummary } from './bot-conversation-items';
import { shownResultDetail, shownResultGlyph, shownResults, type BotMediaItem } from './bot-media';
import { BotMessageActions } from './bot-message-actions';
import { TaskStatusGlyph, useTaskStatusWord, useTaskWhen } from './tasks/task-status';
import { BotFileCard } from './bot-result-card';
import { FailureNoticeRow, NoticeRow, ThreadSummaryRow } from './bot-thread-summary';
import { liveKey } from './bot-conversation-dm';
import { uiRoutes } from '../../lib/routes';
import { ArtifactChatCard } from '../../artifacts/artifact-session';

/**
 * The rows of a Bot chat, drawn: time lines, the Bot's runs and other
 * people's runs on the left, the viewer's own runs on the right. `BotConversation` draws the live session
 * with them, `BotEarlierSessions` the chat's older sessions.
 */

/** A reply's markdown: body type, and headings at the body rung, never a page heading inside chat. */
export const REPLY_CLASS = cn(
  MESSAGE_TEXT_CLASS,
  'min-w-0 [&_.kortix-markdown]:text-sm',
  '[&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm',
  '[&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_h4]:font-medium [&_h5]:font-medium [&_h6]:font-medium',
);
/** A message that arrived while the chat was on screen fades in; history and reduced motion do not. */
export const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** A bubble's width: four fifths of the column, so the hover actions always fit beside it. */
const BUBBLE_WIDTH = 'max-w-[80%] min-w-0';
/** Where a message stops when scrolled into view (an opened thread's root): clear of the header's fade and the composer. */
export const ITEM_SCROLL_MARGIN = 'scroll-mt-28 scroll-mb-40';
/** A chip of the chat: an outline control as wide as its text, never wider than the bubble column. */
const CHIP = 'max-w-full min-w-0 shrink justify-start gap-2 font-normal';
/** The same chip with nothing to open. */
const STATIC_CHIP = cn(buttonVariants({ variant: 'outline' }), CHIP, 'pointer-events-none');

/** The "New" line's place: the first unread item's key, and the ref the line reports itself through. */
export interface UnreadMarker {
  key: string | null;
  lineRef: (node: HTMLDivElement | null) => void;
}

/** No "New" line: history read later (`BotEarlierSessions`). */
export const NO_UNREAD: UnreadMarker = { key: null, lineRef: () => {} };

export interface GroupProps {
  enter: ReadonlySet<string>;
  /** The chat's session page. Unused since the reply menu lost "View tasks": a task's chip opens the task. */
  workHref: string;
  runtimeSessionId?: string;
  /** The chat's session: its dot matrix is the working indicator, as on the session page. */
  sessionId: string;
  /** The chat's Bot: a reminder chip reads its Scheduled list. Absent: the list of every Bot. */
  botId?: string;
  /** The Bot works and no reply streams in yet: this group ends in the session's working indicator. */
  typing: boolean;
  /** The Retry of a failed reply: it sends that turn's own message again. Undefined when there is none; offered only for a transient failure. `'reattach'`: only a file blocks it. */
  retry?: (item: ConversationItem) => (() => void) | 'reattach' | undefined;
  unread: UnreadMarker;
  /** Reply to a message (absent when the viewer cannot write). */
  onReply?: (item: ConversationItem) => void;
  /** The sender's name over a person run from someone else (`showSender`); null draws no name. */
  senderName?: (item: ConversationItem) => string | null;
  /**
   * A channel: who wrote a run (a person's face and name, an agent's mark and
   * name), drawn over it in place of `senderName`. Null draws nothing (the
   * viewer's own run). Absent: a 1:1, which names nobody but other people.
   */
  author?: (item: ConversationItem) => ReactNode;
  /** What the busy turn does now, beside the working indicator ("Reading files..."). Absent: the rotating working labels. */
  statusText?: string;
  /** A threaded chat: open a thread in the right panel (the link under a thread's answer). Absent: no thread links. */
  onOpenThread?: (rootId: string) => void;
  /** The thread the right panel shows now: its link and the answer above it read as selected. */
  openThreadId?: string | null;
}

type RowViewProps = GroupProps & {
  row: ConversationRow;
  /** Unused: a person item carries its own send state (`unsent`). Older callers still pass null. */
  unsent?: null;
  /** Send a message that did not send again. */
  resend?: (item: ConversationItem) => void;
};

/** One level of `===`: two arrays or plain objects whose entries are the same values. */
function shallowSame(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/** Two items that draw the same: every field equal, nested arrays and objects one level deep. */
export function sameItem(a: ConversationItem, b: ConversationItem): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => shallowSame((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** A row that draws the same as before: `conversationRows` builds new objects on every pass. */
function sameRow(a: ConversationRow, b: ConversationRow): boolean {
  if (a === b) return true;
  if (a.type === 'time' || b.type === 'time') return a.type === 'time' && b.type === 'time' && a.key === b.key && a.at === b.at;
  return a.key === b.key && a.side === b.side && a.items.length === b.items.length && a.items.every((item, i) => sameItem(item, b.items[i]!));
}

/**
 * One row of the chat. Memoized: a streamed word re-draws only the row whose
 * items changed, not every row above it.
 */
export const RowView = memo(function RowView({ row, unsent: _unsent, resend, ...props }: RowViewProps) {
  if (row.type === 'time') return <TimeLine at={row.at} />;
  if (row.side === 'person' || row.side === 'peer') {
    const first = row.items[0];
    return (
      <PersonGroup
        align={row.side === 'peer' ? 'start' : 'end'}
        items={row.items}
        enter={props.enter}
        unread={props.unread}
        resend={resend}
        onReply={props.onReply}
        sender={first ? (props.senderName?.(first) ?? null) : null}
        author={first && props.author ? props.author(first) : null}
      />
    );
  }
  return <BotGroup {...props} items={row.items} />;
},
(prev, next) => {
  const keys = Object.keys(next) as (keyof RowViewProps)[];
  if (keys.length !== Object.keys(prev).length) return false;
  return keys.every((key) => (key === 'row' ? sameRow(prev.row, next.row) : prev[key] === next[key]));
});

/** Splice the "New" line in before the first unread item of a group (a group's first item gets it above the group). */
function withUnread(item: ConversationItem, index: number, unread: UnreadMarker, node: ReactNode) {
  if (index === 0 || item.key !== unread.key) return node;
  return (
    <Fragment key={item.key}>
      <UnreadLine lineRef={unread.lineRef} />
      {node}
    </Fragment>
  );
}

/**
 * One run of the Bot's messages: bubbles and cards on the column's left edge,
 * stacked tight. While the Bot works and nothing streams in yet, the run ends
 * in a bubble with the typing dots.
 */
export function BotGroup({
  sessionId,
  botId,
  items,
  enter,
  runtimeSessionId,
  typing,
  retry,
  unread,
  onReply,
  statusText,
  onOpenThread,
  openThreadId,
  author,
}: GroupProps & { items: ConversationItem[] }) {
  const last = items[items.length - 1];
  const shapes = runCorners(items);
  const head = author && items[0] ? author(items[0]) : null;
  return (
    // The open thread is marked on its own link (`ThreadSummaryRow`), never with a band: a band boxes the bubbles and moves the rows below.
    <div className="flex flex-col items-start gap-1">
      {head}
      {items.map((item, index) => {
        const node = (
          <BotItem
            key={item.key}
            item={item}
            shape={shapes[index] ?? ''}
            entering={enter.has(item.key)}
            botId={botId}
            runtimeSessionId={runtimeSessionId}
            retry={item === last && item.kind === 'failed' ? retry?.(item) : undefined}
            onReply={onReply}
            thread={onOpenThread ? { onOpen: onOpenThread, openId: openThreadId ?? null } : undefined}
          />
        );
        return withUnread(item, index, unread, node);
      })}
      {typing ? (
        // The Bot is working: the glyph on the bubbles' left edge, then what the turn does now, or the
        // session page's shimmering status ("Thinking", then the rotating working labels).
        <SessionBusyIndicator ambient statusText={statusText} sessionId={sessionId} glyph={<Dotm3x3_19 size={20} className="shrink-0" />} className="h-9 px-1" />
      ) : null}
    </div>
  );
}

function BotItem({
  item,
  shape,
  entering,
  botId,
  runtimeSessionId,
  retry,
  onReply,
  thread,
}: {
  item: ConversationItem;
  /** This item's corners in its run (`runCorners`). */
  shape: string;
  entering: boolean;
  botId?: string;
  runtimeSessionId?: string;
  retry?: (() => void) | 'reattach';
  onReply?: (item: ConversationItem) => void;
  thread?: ThreadRowProps;
}) {
  const t = useTranslations('botPage');
  const { projectId } = useSessionIds();
  if (item.kind === 'result') {
    // Files and links the Bot handed over: one compact card each (icon, title, kind, Preview),
    // never the session's full show viewer. Inline content, and calls still running, keep it.
    const results = shownResults(item.calls, item.at);
    // A call with nothing to open (inline content, or still running) keeps the show viewer, above the files.
    const viewer = results.length > 0 ? item.calls.filter((call) => shownResults([call], item.at).length === 0) : item.calls;
    if (results.length > 0 && viewer.length === 0) return <ResultItems items={results} shape={shape} entering={entering} />;
    if (results.length > 0)
      return (
        <div className={cn('flex w-full flex-col gap-1', BUBBLE_WIDTH)}>
          <div className={cn('w-full rounded-2xl *:rounded-[inherit] [&_[data-component=tool-trigger]]:rounded-[inherit]', entering && ENTER)}>
            <ResultCards calls={viewer} runtimeSessionId={runtimeSessionId} />
          </div>
          <ResultItems items={results} shape={shape} entering={entering} />
        </div>
      );
    return (
      // The card takes its run's corners like a bubble (joins tight, outer corners round), not its own `rounded-xl`.
      <div className={cn('w-full *:rounded-[inherit] [&_[data-component=tool-trigger]]:rounded-[inherit]', shape, BUBBLE_WIDTH, entering && ENTER)}>
        <ResultCards calls={item.calls} runtimeSessionId={runtimeSessionId} />
      </div>
    );
  }
  if (item.kind === 'task') return <TaskChip item={item} entering={entering} />;
  if (item.kind === 'reminder') return <ReminderRow item={item} entering={entering} />;
  if (item.kind === 'remind') return <ReminderChip item={item} botId={botId} entering={entering} />;
  if (item.kind === 'notice')
    return item.failure ? (
      <FailureNoticeRow text={item.text} className={cn('py-1', entering && ENTER)} />
    ) : (
      <NoticeRow text={item.text} className={cn('py-1', entering && ENTER)} />
    );
  if (item.kind === 'thread') return thread ? <ThreadRow summary={item.thread} {...thread} /> : null;
  if (item.kind === 'working') return <ThreadWorkingItem item={item} entering={entering} />;
  if (item.kind === 'failed') {
    // A Retry that only a file blocks says so, where the Retry would stand.
    const reattach = retry === 'reattach' ? <p className="text-muted-foreground text-xs">{t('chat.reattachToRetry')}</p> : null;
    const again = retry === 'reattach' ? undefined : retry;
    if (!item.error)
      return reattach ? (
        <div className={cn('flex flex-col items-start gap-1', entering && ENTER)}>
          <FailedLine label={t('chat.replyFailed')} />
          {reattach}
        </div>
      ) : (
        <FailedLine className={cn(entering && ENTER)} label={t('chat.replyFailed')} retry={again} />
      );
    // The session page's error row: the reason and its fix (credits, plan, provider key). Retry only where a second try can work.
    return (
      <div className={cn('flex w-full flex-col items-start gap-1', BUBBLE_WIDTH, entering && ENTER)}>
        <TurnErrorDisplay errorText={item.error.text} errorDetails={item.error.details} errorRaw={item.error.raw} className="w-full" />
        {item.error.transient ? (again ? <RetryButton onClick={again} /> : reattach) : null}
      </div>
    );
  }
  if (item.kind !== 'bot') return null;
  const message = (
    <div data-item-key={item.key} className={cn('group/message flex w-full items-center gap-1', ITEM_SCROLL_MARGIN, entering && ENTER)}>
      <Bubble variant="secondary" align="start" className={cn('mr-0', shape, BUBBLE_WIDTH)}>
        <div className={REPLY_CLASS}>
          <ThrottledMarkdown content={item.text} isStreaming={item.streaming} revealKey={item.streaming ? item.key : undefined} />
        </div>
      </Bubble>
      {item.streaming ? null : (
        <BotMessageActions
          text={item.text}
          reply
          remind
          onReply={onReply ? () => onReply(item) : undefined}
          time={<FullTime at={item.at} />}
          workHref={item.workSessionId && projectId ? uiRoutes().session(projectId, item.workSessionId) : undefined}
          remindSessionId={item.workSessionId}
        />
      )}
    </div>
  );
  if (!item.files?.length && !item.artifacts?.length) return message;
  // Under its text, what the post hands over: the artifacts (the outcome itself) first, then the files, one card each.
  return (
    <div className="flex w-full flex-col items-start gap-1">
      {message}
      {item.artifacts?.length ? <MessageArtifacts urls={item.artifacts} entering={entering} /> : null}
      {item.files?.length ? <ResultItems items={postFiles(item.files, item.at)} shape={shape} entering={entering} /> : null}
    </div>
  );
}

/**
 * The Kortix artifacts a message hands over or links to, under its text: one
 * live card each (`ArtifactChatCard`), as wide as a file card at most.
 */
export function MessageArtifacts({ urls, entering = false }: { urls: readonly string[]; entering?: boolean }) {
  return (
    <div className={cn('flex w-full max-w-114 min-w-0 flex-col gap-2', entering && ENTER)}>
      {urls.map((url) => (
        <ArtifactChatCard key={url} url={url} />
      ))}
    </div>
  );
}

/**
 * A thread the Agent works on with no answer yet, where the answer will
 * stand: the worker's reply as it streams in (`useBotThreadLiveReply`), drawn
 * as the post it becomes; before any text, the working indicator with what
 * the worker does now, or the rotating working labels.
 */
function ThreadWorkingItem({ item, entering }: { item: Extract<ConversationItem, { kind: 'working' }>; entering: boolean }) {
  const { projectId } = useSessionIds();
  const live = useBotThreadLiveReply(projectId, item.sessionId, { enabled: item.sessionId !== null, threadRootId: item.rootId });
  if (live?.messageId && live.text && !live.postedAs) {
    const reply: ConversationItem = { kind: 'bot', key: liveKey(live.messageId), text: live.text, at: messageTime(live.at), streaming: live.streaming, post: 'live' };
    return <BotItem item={reply} shape={bubbleCorners(0, 1)} entering={entering} />;
  }
  return <WorkingLine text={live?.activity || undefined} className={cn(entering && ENTER)} />;
}

/**
 * The Agent works and writes no text yet, on the Agent's side: the chat's
 * typing indicator (the session page's `SessionBusyIndicator`), with what it
 * does now, or with no text the shimmering "Thinking" and rotating labels.
 */
export function WorkingLine({ text, className }: { text?: string; className?: string }) {
  return (
    // The indicator is its own `role="status"` region: a second one around it would announce twice.
    <SessionBusyIndicator ambient statusText={text} glyph={<Dotm3x3_19 size={20} className="shrink-0" />} className={cn('h-9 px-1', className)} />
  );
}

/** What a row needs to draw a thread summary: the open callback and the open thread. */
interface ThreadRowProps {
  onOpen: (rootId: string) => void;
  openId: string | null;
}

function ThreadRow({ summary, onOpen, openId }: ThreadRowProps & { summary: ThreadSummary }) {
  return <ThreadSummaryRow thread={summary} open={openId === summary.rootId} onOpen={onOpen} />;
}

/** A post's files as result cards: the file's name, its kind, Preview. */
export function postFiles(files: readonly { path: string; kind: string }[], at: string): BotMediaItem[] {
  const seen = new Set<string>();
  return files.flatMap((file): BotMediaItem[] => {
    if (seen.has(file.path)) return [];
    seen.add(file.path);
    const name = file.path.replace(/\/+$/, '').split('/').pop() || file.path;
    return [{ kind: 'file', key: `file:${file.path}`, name, path: file.path, type: file.kind || 'file', at }];
  });
}

/**
 * One run of one person's messages: filled bubbles stacked tight, on the
 * column's right edge for the viewer's own (Reply and Copy on each bubble's
 * left on hover) and on its left edge for someone else's (the actions on the
 * bubble's right). In a shared chat, a run from someone else opens with their
 * name. A reply opens
 * with the message it answers as a quote strip; Copy copies the person's own
 * text only. A message that did not send says so under its bubble, with the
 * send error's row when it has one, and Retry when a second try can work.
 */
function PersonGroup({
  align,
  items,
  enter,
  unread,
  resend,
  onReply,
  sender,
  author = null,
}: {
  /** `end`: the viewer's own run, on the right. `start`: someone else's, on the left. */
  align: 'start' | 'end';
  items: ConversationItem[];
  enter: ReadonlySet<string>;
  unread: UnreadMarker;
  /** Send a message again (one that did not send). */
  resend?: (item: ConversationItem) => void;
  onReply?: (item: ConversationItem) => void;
  /** The name over the run; null draws none. */
  sender: string | null;
  /** A channel's author line over the run (`GroupProps.author`); it takes the place of `sender`. */
  author?: ReactNode;
}) {
  const people = items.filter((item) => item.kind === 'person');
  return (
    <div className={cn('flex flex-col gap-1', align === 'end' ? 'items-end' : 'items-start')}>
      {author ?? (sender ? <p className="text-muted-foreground max-w-[80%] truncate text-xs">{sender}</p> : null)}
      {items.map((item, index) =>
        item.kind === 'person'
          ? withUnread(
              item,
              index,
              unread,
              <Fragment key={item.key}>
                <PersonItem
                  align={align}
                  item={item}
                  shape={bubbleCorners(people.indexOf(item), people.length)}
                  entering={enter.has(item.key)}
                  onReply={onReply}
                />
                {item.unsent !== undefined ? <NotSent error={item.unsent} note={item.unsentNote} retry={resend ? () => resend(item) : undefined} /> : null}
              </Fragment>,
            )
          : null,
      )}
    </div>
  );
}

/**
 * The files of a person message, as the session transcript draws them: its
 * attachment blocks and the `<file>` tags in its text, in block order.
 */
export function usePersonFiles(blocks: Extract<ConversationItem, { kind: 'person' }>['blocks']) {
  return useMemo(() => {
    if (!blocks?.length) return [];
    const uploads = blocks.flatMap((block, sourcePartIndex) =>
      block.type === 'text' && !block.synthetic ? parseFileReferences(block.text).files.map((file) => ({ ...file, sourcePartIndex })) : [],
    );
    return normalizeAttachments(blocks, uploads);
  }, [blocks]);
}

/** One message of the person: its files, then the quote strip when it is a reply, then their own text. */
function PersonItem({
  align,
  item,
  shape,
  entering,
  onReply,
}: {
  align: 'start' | 'end';
  item: Extract<ConversationItem, { kind: 'person' }>;
  /** This bubble's corners in its run (`bubbleCorners`). */
  shape: string;
  entering: boolean;
  onReply?: (item: ConversationItem) => void;
}) {
  const { quote, text } = parseReply(item.text);
  const files = usePersonFiles(item.blocks);
  const own = align === 'end';
  // The bubble's inner edge: `ml-0` on the right (own), `mr-0` on the left (someone else's).
  const edge = own ? 'ml-0' : 'mr-0';
  const actions = <BotMessageActions text={text} onReply={onReply ? () => onReply(item) : undefined} time={<FullTime at={item.at} />} at={item.at} side={own ? 'end' : 'start'} />;
  const bubble = quote || text;
  return (
    <div data-item-key={item.key} className={cn('group/message flex w-full items-center gap-1', ITEM_SCROLL_MARGIN, own && 'justify-end', entering && ENTER)}>
      {own ? actions : null}
      {files.length > 0 ? (
        // The files sit above the text, on the bubble's side, as in the session transcript.
        <div className={cn('flex min-w-0 flex-col gap-1', BUBBLE_WIDTH, own ? 'items-end' : 'items-start')}>
          <MessageAttachments attachments={files} />
          {bubble ? <PersonBubble align={align} edge={edge} shape={shape} quote={quote} text={text} width="max-w-full min-w-0" /> : null}
        </div>
      ) : (
        <PersonBubble align={align} edge={edge} shape={shape} quote={quote} text={text} width={BUBBLE_WIDTH} />
      )}
      {own ? null : actions}
    </div>
  );
}

/** The bubble of a person message: the quote strip when it is a reply, then the person's own text. */
function PersonBubble({
  align,
  edge,
  shape,
  quote,
  text,
  width,
}: {
  align: 'start' | 'end';
  edge: string;
  shape: string;
  quote: string | null;
  text: string;
  /** The bubble's width cap: the column's 80% on its own, the files column's width under files. */
  width: string;
}) {
  if (!quote) {
    return (
      <Bubble align={align} className={cn(edge, shape, width)}>
        {text ? <BubbleContent className={MESSAGE_TEXT_CLASS}>{text}</BubbleContent> : null}
      </Bubble>
    );
  }
  // A reply: a tight inset holds the quote, one line in a page-coloured block, then the
  // person's words on the quote text's left edge.
  return (
    <Bubble align={align} className={cn(edge, 'flex flex-col gap-0.5 p-1 pb-1.5', shape, width)}>
      <blockquote
        className={cn(
          'bg-background min-w-0 rounded-b-md px-2 py-1',
          // Concentric with the bubble: its top radius minus the p-1 inset (xl 14px → lg 10px,
          // a run's 6px join → xs 2px).
          shape.includes('rounded-t-md') || shape === 'rounded-md' ? 'rounded-t-xs' : 'rounded-t-xl',
        )}
      >
        <p className="text-muted-foreground truncate text-xs leading-5">{quote.replace(/\s+/g, ' ')}</p>
      </blockquote>
      {text ? <BubbleContent className={cn(MESSAGE_TEXT_CLASS, 'px-2 pt-0.5')}>{text}</BubbleContent> : null}
    </Bubble>
  );
}

/**
 * What the Bot made. A file is a card with its first page (`BotFileCard`), in a
 * grid of equal tiles; the card opens it in the panel on the right. A link is
 * a short row (its icon, title, host, Open) that opens in a new tab.
 */
export function ResultItems({ items, shape, entering }: { items: BotMediaItem[]; shape: string; entering: boolean }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const preview = (path: string) => useFilePreviewStore.getState().openPreview(path);
  const files = items.filter((item): item is Extract<BotMediaItem, { kind: 'file' }> => item.kind === 'file');
  const links = items.filter((item): item is Extract<BotMediaItem, { kind: 'link' }> => item.kind === 'link');
  return (
    <div className={cn('flex flex-col gap-2', BUBBLE_WIDTH, 'w-full', entering && ENTER)}>
      {files.length > 0 ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {files.map((result) => (
            <BotFileCard key={result.key} result={result} onOpen={preview} />
          ))}
        </div>
      ) : null}
      {links.length > 0 ? (
        <div className={cn('bg-background divide-y overflow-hidden border', files.length > 0 ? 'rounded-2xl' : shape)}>
          {links.map((result) => (
            <Item key={result.key} size="sm" className="rounded-none border-0 px-3 py-2.5">
              <ItemMedia variant="icon" className="text-muted-foreground rounded-lg">
                {shownResultGlyph(result)}
              </ItemMedia>
              <ItemContent className="min-w-0 gap-0.5">
                <ItemTitle className="text-foreground block w-full truncate font-normal">{result.name}</ItemTitle>
                <ItemDescription className="truncate text-xs">{shownResultDetail(result)}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button variant="outline" asChild>
                  <a href={result.url} target="_blank" rel="noopener noreferrer">
                    {t.raw('texted077f3d8125')}
                  </a>
                </Button>
              </ItemActions>
            </Item>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A task's title for the screen: its goal's first sentence, links without their scheme. */
export function taskLabel(run: Pick<BotRun, 'title'>): string {
  return taskTitle(run.title).replace(/https?:\/\//g, '');
}

/** The task status a run without a task shows: its own state. */
const RUN_STATUS = { running: 'working', failed: 'failed' } as const;

/**
 * Work the Bot handed to a background session, as one chip: the task's status
 * glyph and its title. The steps and the result are in the Tasks panel, which
 * the chip opens (`?pane=tasks&task=<id>`, so Back returns to the chat). Hover
 * or focus starts the task's read, so the panel paints from cache. A status
 * the glyph alone does not say is written beside the title: when a scheduled
 * task runs next, that it waits on the person, that it failed. A run that is
 * no task of the viewer (an older run) is the same chip without the link. A
 * live app the task left running follows as one row, the only way to open it.
 */
function TaskChip({ item, entering }: { item: Extract<ConversationItem, { kind: 'task' }>; entering: boolean }) {
  const { run, report } = item;
  const task = useChatTask(run);
  const title = task?.title ?? (report?.title || taskLabel(run));
  const ports = report?.ports ?? [];
  const chip = task ? (
    <TaskChipButton task={task} />
  ) : (
    <span className={STATIC_CHIP}>
      <TaskStatusGlyph task={{ kind: 'task', status: RUN_STATUS[run.status as keyof typeof RUN_STATUS] ?? 'done' }} />
      <span className="min-w-0 truncate" title={title}>
        {title}
      </span>
    </span>
  );
  if (ports.length === 0) return <div className={cn('flex', BUBBLE_WIDTH, entering && ENTER)}>{chip}</div>;
  return (
    <div className={cn('flex w-full flex-col items-start gap-1', BUBBLE_WIDTH, entering && ENTER)}>
      {chip}
      <div className="bg-background w-full overflow-hidden rounded-lg border [&>*:first-child]:border-t-0">
        {ports.map((port) => (
          <TaskAppRow key={port} sessionId={run.session_id} port={port} title={title} />
        ))}
      </div>
    </div>
  );
}

/**
 * The viewer's task behind a run of the chat, by its session: from the Bot's
 * open tasks, else its done ones (the Tasks panel reads the same two cache
 * entries). Undefined while they load and for a run that is no task.
 */
function useChatTask(run: BotRun): BotTask | undefined {
  const { projectId } = useSessionIds();
  const open = useBotTasks(projectId, { botId: run.bot_id, view: 'open' });
  const done = useBotTasks(projectId, { botId: run.bot_id, view: 'done' });
  const mine = (task: BotTask) => task.kind === 'task' && task.session_id === run.session_id;
  return open.data?.tasks.find(mine) ?? done.data?.tasks.find(mine);
}

/** The states a glyph alone does not say: the chip writes them out. */
const SPOKEN_STATUSES: ReadonlySet<BotTask['status']> = new Set(['scheduled', 'needs_you', 'failed']);

/** A task's chip: one button that opens the task in the Tasks panel. */
function TaskChipButton({ task }: { task: BotTask }) {
  const t = useTranslations('botPage.tasks');
  const statusWord = useTaskStatusWord();
  const when = useTaskWhen();
  const { projectId } = useSessionIds();
  const prefetch = usePrefetchBotTask(projectId);
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const status = statusWord(task.status);
  // A scheduled task says when it runs next ("Today 4:06 PM"); the other spoken states say their word.
  const next = task.status === 'scheduled' ? when(task.next_at) : '';
  const spoken = SPOKEN_STATUSES.has(task.status) ? next || status : null;
  return (
    <Button
      variant="outline"
      aria-label={t('open', { title: task.title, status })}
      onClick={() => navigate(`${pathname}?pane=tasks&task=${encodeURIComponent(task.task_id)}`)}
      onPointerEnter={() => prefetch(task.task_id)}
      onFocus={() => prefetch(task.task_id)}
      className={CHIP}
    >
      {/* The status tone is on the glyph only; the words beside it stay ink and meta (contrast rule, primitives/status.tsx). */}
      <TaskStatusGlyph task={task} />
      <span className="min-w-0 truncate" title={task.title}>
        {task.title}
      </span>
      {spoken ? <span className="text-muted-foreground shrink-0 tabular-nums">{spoken}</span> : null}
    </Button>
  );
}

/**
 * A reminder that fired into the chat: one quiet line, "Reminder · 4:06 PM",
 * on the Bot's side. It says why the Bot speaks now; the Bot's own message
 * below it carries the reminder. The stored text is the Bot's note to itself,
 * so it is the line's tooltip, never a quote in the chat.
 */
function ReminderRow({ item, entering }: { item: Extract<ConversationItem, { kind: 'reminder' }>; entering: boolean }) {
  const t = useTranslations('botPage.chat');
  return (
    <p title={item.text || undefined} className={cn('text-muted-foreground flex items-center gap-2 px-1 py-1 text-xs', entering && ENTER)}>
      <BellSimpleIcon aria-hidden className="size-3.5 shrink-0" />
      {t(item.recurring ? 'reminderRecurring' : 'reminder')}
    </p>
  );
}

/**
 * A reminder the Bot set on this chat, as one chip above the line that
 * confirms it: the bell and what the reminder says. While the reminder is
 * active the chip also says when it fires next and opens the Scheduled list
 * (`?pane=tasks&view=scheduled`, so Back returns to the chat). Once it fired
 * or was cancelled the chip stays as the record of the request: no time, and
 * nothing to open. The bell never changes, so the chip keeps its shape.
 */
function ReminderChip({ item, botId, entering }: { item: Extract<ConversationItem, { kind: 'remind' }>; botId?: string; entering: boolean }) {
  const t = useTranslations('botPage.chat');
  const when = useTaskWhen();
  const { projectId } = useSessionIds();
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const { data, refetch } = useBotTasks(projectId, { botId, view: 'scheduled' });
  const active = data?.tasks.find((task) => task.kind === 'reminder' && task.task_id === item.reminderId);
  // A reminder set while the chat is on screen is not in the cached list yet: read the list once.
  const read = useRef(false);
  useEffect(() => {
    if (!entering || active || read.current) return;
    read.current = true;
    void refetch();
  }, [entering, active, refetch]);
  const text = item.text || active?.title || '';
  const next = active ? when(active.next_at) : '';
  const body = (
    <>
      <BellSimpleIcon aria-hidden className="text-muted-foreground" />
      <span className={cn('min-w-0 truncate', text && 'sr-only')}>{t('reminder')}</span>
      {text ? (
        <span className="min-w-0 truncate" title={text}>
          {text}
        </span>
      ) : null}
      {next ? <span className="text-muted-foreground shrink-0 tabular-nums">{next}</span> : null}
    </>
  );
  return (
    <div className={cn('flex', BUBBLE_WIDTH, entering && ENTER)}>
      {active ? (
        <Button variant="outline" onClick={() => navigate(`${pathname}?pane=tasks&view=scheduled`)} className={CHIP}>
          {body}
        </Button>
      ) : (
        <span className={STATIC_CHIP}>{body}</span>
      )}
    </div>
  );
}

/**
 * An app a task left running, opened in the panel's browser. The task ran in a
 * box of its own, so the browser is pointed at that box: `localhost` in the
 * chat's box is a different machine.
 */
function TaskAppRow({ sessionId, port, title }: { sessionId: string; port: number; title: string }) {
  const t = useTranslations('botPage.tasks');
  const tPreview = useTranslations('hardcodedUi.i18nComplete');
  const { projectId } = useSessionIds();
  const panel = useOptionalSessionPanel();
  const session = useWorkspaceSession(projectId, sessionId);
  const sandboxId = session.data?.sandbox_url?.match(/\/p\/([^/]+)\//)?.[1];
  const open = sandboxId && panel ? () => panel.openBrowser({ url: `http://localhost:${port}/`, title, sandboxId }) : undefined;
  return (
    <Item size="sm" className={cn('rounded-none border-0 border-t px-3 py-2', open && 'hover:bg-hover cursor-pointer')} onClick={open}>
      <ItemMedia className="text-muted-foreground w-8">
        <GlobeSimpleIcon className="size-4" />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="text-foreground block w-full truncate font-normal">{t('app')}</ItemTitle>
        <ItemDescription className="truncate text-xs tabular-nums">{t('appPort', { port })}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button
          variant="outline"
          disabled={!open}
          onClick={(event) => {
            event.stopPropagation();
            open?.();
          }}
        >
          {tPreview.raw('text324b134f57c7')}
        </Button>
      </ItemActions>
    </Item>
  );
}

/**
 * Under a message that did not send: "Not sent", then the send error's row
 * (the session page's `TurnErrorDisplay`: a billing card, a provider-key fix)
 * when the send gave a typed error, or the refusal's reason in words (`note`,
 * no error row). Retry shows when a second try can work:
 * a prompt the server gave up on (no typed error) or a transient failure.
 */
export function NotSent({
  error,
  note,
  retry,
  align = 'end',
}: {
  error: KortixSendError | null;
  note?: string;
  retry?: () => void;
  /** `end`: under the viewer's own bubble, on the right. `start`: under a channel row's text. */
  align?: 'start' | 'end';
}) {
  const t = useTranslations('botPage');
  const again = retry && (!error || sendFailureIsTransient(error)) ? retry : undefined;
  const edge = align === 'end' ? 'items-end' : 'items-start';
  // A refusal said in words (the Agent's thread limit): "Not sent" and the reason, nothing else.
  if (note)
    return (
      <div className={cn('flex w-full flex-col gap-0.5', edge, BUBBLE_WIDTH)}>
        <FailedLine label={t('chat.notSent')} retry={again} />
        <p className={cn('text-muted-foreground text-xs text-pretty', align === 'end' && 'text-right')}>{note}</p>
      </div>
    );
  if (!error) return <FailedLine label={t('chat.notSent')} retry={again} />;
  return (
    <div className={cn('flex w-full flex-col gap-1', edge, BUBBLE_WIDTH)}>
      <FailedLine label={t('chat.notSent')} retry={again} />
      <TurnErrorDisplay error={error} className="w-full" />
    </div>
  );
}

/** A small muted line under a bubble that did not go through, with Retry. */
function FailedLine({ label, retry, className }: { label: string; retry?: () => void; className?: string }) {
  return (
    <p className={cn('text-muted-foreground flex items-center gap-1.5 text-xs', className)}>
      <XCircleIcon className={cn('size-3.5 shrink-0', STATUS_TEXT.destructive)} />
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      {retry ? <RetryButton onClick={retry} /> : null}
    </p>
  );
}

/** The inline Retry of a failed line. */
function RetryButton({ onClick }: { onClick: () => void }) {
  const t = useTranslations('botPage');
  return (
    <Button variant="link" className="text-foreground h-auto px-0 text-xs" onClick={onClick}>
      {t('chat.retry')}
    </Button>
  );
}

/** The files, pages and links the Bot showed, as the session draws them: a card, or one carousel for several. */
function ResultCards({ calls, runtimeSessionId }: { calls: ToolCallBlock[]; runtimeSessionId?: string }) {
  if (calls.length === 1) return <ToolPartRenderer call={calls[0]!} sessionId={runtimeSessionId} />;
  return <ShowGroupRenderer calls={calls} sessionId={runtimeSessionId} />;
}

const fullDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getFullDateTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = fullDateTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' });
    fullDateTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

const shortTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getShortTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = shortTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    shortTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();
function getShortDateFormat(locale: string, includeYear: boolean): Intl.DateTimeFormat {
  const key = `${locale}\u0000${includeYear ? '1' : '0'}`;
  let formatter = shortDateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      ...(includeYear ? { year: 'numeric' } : {}),
    });
    shortDateFormatters.set(key, formatter);
  }
  return formatter;
}

export function FullTime({ at }: { at: string }) {
  const locale = useLocale();
  return <>{getFullDateTimeFormat(locale).format(new Date(messageTime(at)))}</>;
}

/** The centred time over a run that starts the chat, a new day, or follows a quiet gap: "Today 2:09 AM", "Nov 28 12:47 PM". */
export function TimeLine({ at }: { at: string }) {
  const t = useTranslations('botPage');
  const locale = useLocale();
  const iso = messageTime(at);
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const time = getShortTimeFormat(locale).format(date);
  const label =
    date.toDateString() === today.toDateString()
      ? t('chat.today', { time })
      : date.toDateString() === yesterday.toDateString()
        ? t('chat.yesterday', { time })
        : `${getShortDateFormat(locale, date.getFullYear() !== today.getFullYear()).format(date)} ${time}`;
  return (
    <p className="text-muted-foreground text-center text-xs tabular-nums">
      <time dateTime={iso}>{label}</time>
    </p>
  );
}

/** The line above messages that arrived while the reader was away. Blue means unread, as on agent rows. */
export function UnreadLine({ lineRef }: { lineRef: (node: HTMLDivElement | null) => void }) {
  const t = useTranslations('botPage');
  return (
    <div ref={lineRef} role="separator" aria-label={t('chat.unread')} className="flex items-center gap-2">
      {/* The hairline carries the unread hue; the word stays meta ink (an accent paints a line or glyph, never text). */}
      <span aria-hidden className="border-kortix-blue flex-1 border-t" />
      <span aria-hidden className="text-muted-foreground text-xs">
        {t('chat.unread')}
      </span>
    </div>
  );
}
