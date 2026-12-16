'use client';

import type { Bot } from '@kortix/sdk';
import { XCircleIcon } from '@phosphor-icons/react';
import { memo, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import Loading from '../../primitives/loading';
import { STATUS_TEXT } from '../../primitives/status';
import { UserAvatar } from '../../primitives/user-avatar';
import { useSessionIds } from '../../providers/session-ids';
import { MESSAGE_TEXT_CLASS, MessageRow } from '../../session/turn/message-row';
import { ThrottledMarkdown } from '../../session/turn/throttled-markdown';
import { MessageAttachments } from '../../session/turn/user-message';
import { dayKind, markdownToPlainText } from '../spaces/space-timeline';
import { messageTime, parseReply, type ConversationItem, type ThreadSummary } from './bot-conversation-items';
import {
  ENTER,
  FullTime,
  ITEM_SCROLL_MARGIN,
  MessageArtifacts,
  NotSent,
  REPLY_CLASS,
  ResultItems,
  WorkingLine,
  postFiles,
  sameItem,
  usePersonFiles,
} from './bot-conversation-rows';
import type { FlatRow } from './bot-flat-rows';
import { BotMessageActions, useAgeClock } from './bot-message-actions';
import { FailureNoticeRow, NoticeRow } from './bot-thread-summary';

/**
 * A channel's rows as Slack draws them (`ThreadedSource.layout: 'flat'`):
 * every message on the left with no bubble, the author's 36px face in the
 * gutter (`MessageRow`), the name and the time on its first line. A message
 * that continues its author's run shows neither; its time shows in the gutter
 * on hover. The row's actions float at its top-right on hover. Under a
 * message with a thread, one summary line opens it.
 */

/** Who wrote a message: an agent by its name (`bot_id`), a person by user id (null: unstamped). */
export type ChatAuthorRef = { kind: 'agent'; name: string } | { kind: 'person'; id: string | null };

/** An author as a row draws them: a display name, and the agent's mark or the person's face. */
export interface ChatAuthor {
  name: string;
  /** An agent: its mark (`BotMarkTile`). */
  bot?: Pick<Bot, 'bot_id'> & { color?: string | null; builtin?: boolean };
  /** A person: their photo, and the email their initials and fill are keyed on. */
  avatarUrl?: string | null;
  email?: string;
  /** The key a person's fill colour is keyed on (their user id). */
  colorKey?: string;
}

export interface FlatRowProps {
  /** Who an author is (`ChatAuthorRef`). */
  who: (ref: ChatAuthorRef) => ChatAuthor;
  enter: ReadonlySet<string>;
  /** Reply in the message's thread (absent when the viewer cannot write). */
  onReply?: (item: ConversationItem) => void;
  /** Send a message that did not send again. */
  resend?: (item: ConversationItem) => void;
  /** Open a thread in the right panel (the summary line). Absent: a thread panel, which draws no summary. */
  onOpenThread?: (rootId: string) => void;
  /** The thread the right panel shows now: its row reads as selected. */
  openThreadId?: string | null;
  /** The "N replies" line of a thread panel. */
  repliesLine?: ReactNode;
}

/** The author of a message row. */
export function authorRef(item: ConversationItem): ChatAuthorRef {
  if (item.kind === 'bot') return { kind: 'agent', name: item.agentName ?? '' };
  return { kind: 'person', id: item.kind === 'person' ? (item.sender?.id ?? null) : null };
}

/** At most this many faces on a thread's summary line. */
const SUMMARY_FACES = 4;

/** One flat row. Memoized: a streamed word re-draws only the row whose item changed. */
export const FlatRowView = memo(
  function FlatRowView({ row, ...props }: FlatRowProps & { row: FlatRow }) {
    if (row.type === 'day') return <DayLine at={row.at} />;
    if (row.type === 'replies') return <>{props.repliesLine ?? null}</>;
    const { item } = row;
    if (item.kind === 'person' || item.kind === 'bot') return <FlatMessage item={item} head={row.head} thread={row.thread} {...props} />;
    if (item.kind === 'notice')
      return item.failure ? (
        <FailureNoticeRow text={item.text} className={cn('py-1 pl-18', props.enter.has(item.key) && ENTER)} />
      ) : (
        <NoticeRow text={item.text} className={cn('py-2', props.enter.has(item.key) && ENTER)} />
      );
    if (item.kind === 'working') return <WorkingLine className="pl-17" />;
    if (item.kind === 'thread' && props.onOpenThread)
      return (
        <div className="pr-5 pl-18">
          <FlatThreadSummary thread={item.thread} who={props.who} onOpen={props.onOpenThread} />
        </div>
      );
    return null;
  },
  (prev, next) => {
    const keys = Object.keys(next) as (keyof typeof next)[];
    if (keys.length !== Object.keys(prev).length) return false;
    return keys.every((key) => {
      if (key !== 'row') return prev[key] === next[key];
      const a = prev.row;
      const b = next.row;
      if (a === b) return true;
      if (a.type !== b.type || a.key !== b.key) return false;
      if (a.type === 'day' && b.type === 'day') return a.at === b.at;
      if (a.type === 'item' && b.type === 'item') return a.head === b.head && sameItem(a.item, b.item) && sameSummary(a.thread, b.thread);
      return true;
    });
  },
);

function sameSummary(a: ThreadSummary | undefined, b: ThreadSummary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof ThreadSummary)[];
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** A person message or an agent post, as one flat row; its thread's summary line under it. */
function FlatMessage({
  item,
  head,
  thread,
  who,
  enter,
  onReply,
  resend,
  onOpenThread,
  openThreadId,
}: FlatRowProps & { item: Extract<ConversationItem, { kind: 'person' | 'bot' }>; head: boolean; thread?: ThreadSummary }) {
  const { projectId } = useSessionIds();
  const author = who(authorRef(item));
  const time = useRowTime(item.at);
  const agent = item.kind === 'bot';
  const { quote, text } = agent ? { quote: null, text: item.text } : parseReply(item.text);
  const files = usePersonFiles(item.kind === 'person' ? item.blocks : undefined);
  const streaming = agent && item.streaming;
  const selected = !!thread && openThreadId === thread.rootId;
  const toolbar = streaming ? null : (
    <BotMessageActions
      toolbar
      text={text}
      reply={agent}
      remind={agent}
      onReply={onReply ? () => onReply(item) : undefined}
      time={<FullTime at={item.at} />}
      workHref={agent && item.workSessionId && projectId ? uiRoutes().session(projectId, item.workSessionId) : undefined}
      remindSessionId={agent ? item.workSessionId : undefined}
    />
  );
  return (
    <div data-item-key={item.key} className={cn(ITEM_SCROLL_MARGIN, enter.has(item.key) && ENTER)}>
      <MessageRow
        compact={!head}
        selected={selected}
        avatar={<AuthorFace author={author} size="lg" />}
        name={<span className="font-medium">{author.name}</span>}
        time={time}
        toolbar={toolbar}
      >
        {quote ? <p className="text-muted-foreground border-border truncate border-l-2 pl-2 text-xs leading-5">{quote.replace(/\s+/g, ' ')}</p> : null}
        {files.length > 0 ? (
          <div className="mt-1 flex flex-col items-start gap-1">
            <MessageAttachments attachments={files} />
          </div>
        ) : null}
        {agent ? (
          <div className={REPLY_CLASS}>
            <ThrottledMarkdown content={item.text} isStreaming={item.streaming} revealKey={item.streaming ? item.key : undefined} />
          </div>
        ) : text ? (
          <p className={cn(MESSAGE_TEXT_CLASS, 'break-words whitespace-pre-wrap')}>{text}</p>
        ) : null}
        {item.artifacts?.length ? (
          <div className="mt-1.5">
            <MessageArtifacts urls={item.artifacts} />
          </div>
        ) : null}
        {agent && item.files?.length ? (
          <div className="mt-1.5">
            <ResultItems items={postFiles(item.files, item.at)} shape="rounded-lg" entering={false} />
          </div>
        ) : null}
        {item.kind === 'person' && item.unsent !== undefined ? (
          <NotSent align="start" error={item.unsent} note={item.unsentNote} retry={resend ? () => resend(item) : undefined} />
        ) : null}
        {thread && onOpenThread ? <FlatThreadSummary thread={thread} who={who} onOpen={onOpenThread} /> : null}
      </MessageRow>
    </div>
  );
}

/** An author's face: the agent's mark, or the person's avatar. `lg` is the 36px gutter face, `sm` a summary line's. */
export function AuthorFace({ author, size }: { author: ChatAuthor; size: 'lg' | 'sm' }) {
  if (author.bot) return <BotMarkTile bot={author.bot} size={size === 'lg' ? 21 : 14} tile={size === 'lg' ? 36 : 18} />;
  return <UserAvatar email={author.email ?? ''} name={author.name} avatarUrl={author.avatarUrl} colorKey={author.colorKey} size={size === 'lg' ? 'lg' : 'xs'} />;
}

/**
 * The line under a message with a thread: the faces of who replied, "3
 * replies", "Last reply 5 minutes ago". While the thread's agent works:
 * "<Agent> is working…" with the spinner. A thread that ended on a notice, or
 * holds a reply that did not send, says that behind the failure glyph. A
 * click opens the thread in the right panel.
 */
function FlatThreadSummary({ thread, who, onOpen }: { thread: ThreadSummary; who: FlatRowProps['who']; onOpen: (rootId: string) => void }) {
  const t = useTranslations('spaces.view');
  const tc = useTranslations('botPage.chat');
  const locale = useLocale();
  const now = useAgeClock();
  const faces = (thread.repliers ?? '')
    .split(',')
    .filter((key) => key.length > 2)
    .slice(0, SUMMARY_FACES)
    .map((key) => ({ key, author: who(key.startsWith('a:') ? { kind: 'agent', name: key.slice(2) } : { kind: 'person', id: key.slice(2) || null }) }));
  const agent = thread.agent ? who({ kind: 'agent', name: thread.agent }).name : t('agentFallback');
  const problem = thread.working ? null : thread.unsent ? tc('notSent') : thread.failed ? firstLine(markdownToPlainText(thread.failed)) : null;
  const count = thread.replies > 0 ? t('replies', { count: thread.replies }) : '';
  const last = thread.lastAt && now ? t('lastReply', { time: relativeTime(thread.lastAt, locale, now, { style: 'long' }) }) : '';
  return (
    <button
      type="button"
      onClick={() => onOpen(thread.rootId)}
      aria-label={[count, thread.working ? t('working', { agent }) : problem ?? last, tc('openThread')].filter(Boolean).join(', ')}
      // `-mx-1` with `pl-1`: the faces line up with the body text above, and the fill reaches past them.
      className="group/summary hover:bg-hover focus-visible:ring-ring -mx-1 mt-1 flex w-full max-w-md min-w-0 items-center gap-2 rounded-lg py-1 pr-1.5 pl-1 text-left text-xs outline-none focus-visible:ring-2"
    >
      {faces.length > 0 ? (
        <span aria-hidden className="flex shrink-0 items-center gap-0.5">
          {faces.map(({ key, author }) => (
            <AuthorFace key={key} author={author} size="sm" />
          ))}
        </span>
      ) : null}
      {count ? <span className="text-foreground shrink-0 font-medium tabular-nums group-hover/summary:underline">{count}</span> : null}
      {thread.working ? (
        <span className="text-muted-foreground flex min-w-0 items-center gap-1.5">
          {/* `in-[button]:` — the line is a button, where the spinner would turn `text-background` and vanish. */}
          <Loading className="in-[button]:text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate">{t('working', { agent })}</span>
        </span>
      ) : problem ? (
        <span className="text-muted-foreground flex min-w-0 items-center gap-1">
          <XCircleIcon aria-hidden className={cn('size-3.5 shrink-0', STATUS_TEXT.destructive)} />
          <span className="truncate">{problem}</span>
        </span>
      ) : last ? (
        <span className="text-muted-foreground min-w-0 truncate">{last}</span>
      ) : null}
    </button>
  );
}

/** A thread panel's work line: the agent's face and name, then the working indicator. */
export function FlatWorkingRow({ author, text }: { author: ChatAuthor | null; text?: string }) {
  if (!author) return <WorkingLine text={text} className="pl-17" />;
  return (
    <MessageRow avatar={<AuthorFace author={author} size="lg" />} name={<span className="font-medium">{author.name}</span>}>
      <WorkingLine text={text} className="-ml-1 h-7" />
    </MessageRow>
  );
}

/** "Today", "Yesterday", "Monday, December 14": the line that opens a day, centred on a hairline. */
function DayLine({ at }: { at: string }) {
  const t = useTranslations('spaces.view');
  const locale = useLocale();
  const iso = messageTime(at);
  const date = new Date(iso);
  const now = new Date();
  const kind = dayKind(date, now);
  const label =
    kind === 'today'
      ? t('today')
      : kind === 'yesterday'
        ? t('yesterday')
        : getDayFormat(locale, date.getFullYear() !== now.getFullYear()).format(date);
  return (
    <div role="separator" aria-label={label} className="relative flex items-center justify-center px-5 py-2">
      {/* The global border (0.8px `border-border`), not a 1px fill. */}
      <div aria-hidden className="absolute inset-x-5 top-1/2 border-t" />
      <time dateTime={iso} className="bg-background text-muted-foreground relative px-3 py-0.5 text-xs font-medium">
        {label}
      </time>
    </div>
  );
}

/** A row's time: beside the name, in a compact row's gutter (no day period), and the full date in the hint. */
function useRowTime(at: string) {
  const locale = useLocale();
  const iso = messageTime(at);
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const short = getShortTimeFormat(locale);
  const gutter = short
    .formatToParts(date)
    .filter((part) => part.type !== 'dayPeriod')
    .map((part) => part.value)
    .join('')
    .trim();
  return { iso, label: short.format(date), gutter, title: getFullFormat(locale).format(date) };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function cachedFormat(key: string, locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const id = `${key}\u0000${locale}`;
  let formatter = formatters.get(id);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatters.set(id, formatter);
  }
  return formatter;
}
const getShortTimeFormat = (locale: string) => cachedFormat('short', locale, { hour: 'numeric', minute: '2-digit' });
const getFullFormat = (locale: string) => cachedFormat('full', locale, { dateStyle: 'full', timeStyle: 'short' });
const getDayFormat = (locale: string, year: boolean) =>
  cachedFormat(year ? 'day-year' : 'day', locale, { weekday: 'long', month: 'long', day: 'numeric', ...(year ? { year: 'numeric' } : {}) });

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim())?.trim() ?? '';
}
