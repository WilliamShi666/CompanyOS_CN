'use client';

import { XCircleIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Dotm3x3_19 } from '../../primitives/dot-matrix/dotm-3x3-19';
import { STATUS_TEXT } from '../../primitives/status';
import { markdownToPlainText } from '../spaces/space-timeline';
import type { ThreadSummary } from './bot-conversation-items';

/**
 * The link to the rest of a thread, under the Agent's answer on the Agent's
 * side: "2 more replies" in meta ink with no box; hover underlines it. It
 * draws no age: the post above it shows its own on hover, and a second age
 * one line below repeats it. While the worker answers a follow-up, the
 * working glyph and "Working" follow the count. A thread that ended on a
 * notice, or holds a reply that did not send, says that behind the failure
 * glyph. A click opens the thread in the right panel; the open thread's link
 * is the current one (`aria-current`), since a second click keeps it open.
 */
export function ThreadSummaryRow({
  thread,
  open,
  onOpen,
}: {
  thread: ThreadSummary;
  /** The thread shows in the right panel now: the count reads in name ink. */
  open?: boolean;
  onOpen: (rootId: string) => void;
}) {
  const t = useTranslations('botPage.chat');
  const problem = thread.working ? null : thread.unsent ? t('notSent') : thread.failed ? firstLine(markdownToPlainText(thread.failed)) : null;
  const count = thread.replies > 0 ? t(thread.more ? 'threadMoreReplies' : 'threadReplies', { count: thread.replies }) : '';
  // The name a screen reader hears: what the row shows, then what a click does.
  const label = [count, problem, thread.working ? t('threadWorking') : '', t('openThread')].filter(Boolean).join(', ');
  return (
    <button
      type="button"
      onClick={() => onOpen(thread.rootId)}
      aria-label={label}
      aria-current={open ? 'true' : undefined}
      className={cn(
        'group/thread text-muted-foreground relative flex max-w-[80%] min-w-0 items-center gap-1.5 rounded-sm text-xs',
        'focus-visible:ring-kortix-base focus-visible:ring-[0.6px] focus-visible:outline-none',
        // The visible row is one text line: the hit area reaches past it, as tall as a control.
        'after:absolute after:-inset-x-1 after:-inset-y-1.5',
        // The thread the right panel shows: its link reads in title ink, so it is findable in the timeline.
        open && 'text-foreground font-medium',
      )}
    >
      {count ? (
        <span className="shrink-0 tabular-nums underline-offset-2 group-hover/thread:underline">
          {count}
        </span>
      ) : null}
      {problem ? (
        <span className="flex min-w-0 items-center gap-1">
          <XCircleIcon aria-hidden className={cn('size-3.5 shrink-0', STATUS_TEXT.destructive)} />
          <span className="min-w-0 truncate group-hover/thread:underline">{problem}</span>
        </span>
      ) : null}
      {thread.working ? (
        <span className="flex shrink-0 items-center gap-1">
          <Dotm3x3_19 size={14} className="shrink-0" />
          {t('threadWorking')}
        </span>
      ) : null}
    </button>
  );
}

/** A platform notice: one quiet centred line across the column, never a bubble. */
export function NoticeRow({ text, className }: { text: string; className?: string }) {
  return <p className={cn('text-muted-foreground w-full self-stretch px-6 text-center text-xs text-pretty', className)}>{markdownToPlainText(text)}</p>;
}

/** A notice that is why a thread has no answer: where the answer would stand, behind the failure glyph. */
export function FailureNoticeRow({ text, className }: { text: string; className?: string }) {
  return (
    <p className={cn('text-muted-foreground flex max-w-[80%] min-w-0 items-start gap-1.5 px-1 text-xs text-pretty', className)}>
      <XCircleIcon aria-hidden className={cn('mt-px size-3.5 shrink-0', STATUS_TEXT.destructive)} />
      <span className="min-w-0">{markdownToPlainText(text)}</span>
    </p>
  );
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim())?.trim() ?? '';
}
