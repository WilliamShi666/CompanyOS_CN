'use client';

import type { Bot, BotTask } from '@kortix/sdk';
import { DotsThreeIcon, XIcon } from '@phosphor-icons/react';
import { memo, useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import { Checkbox } from '../../../primitives/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { Hint } from '../../../primitives/hint';
import { InlineMetaTime } from '../../../primitives/inline-meta';
import { Skeleton } from '../../../primitives/skeleton';
import { TextShimmer } from '../../../primitives/text-shimmer';
import { plainTextFromMarkdown } from '../../../markdown/inline-code-text';
import { UiLink as Link } from '../../../providers/ui-provider';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import { rowTime, shortAge } from './task-model';
import { TaskStatusGlyph, useTaskWhen } from './task-status';

/** The one leading slot of every row, group header and the add field: all text starts on one x. */
export const LEAD = 'flex w-5 shrink-0 items-center justify-center';
/** The time slot: fixed, so the ⋯ that replaces it on hover moves nothing. */
const TIME_SLOT = 'flex w-14 shrink-0 items-center justify-end';
/** How long the filled check holds before the row leaves for Done: the hit registers. */
export const HIT_STOP_MS = 120;

export interface TaskRowProps {
  task: BotTask;
  /** The Bot of a cross-Bot list: its mark and name end line 2. Null on one Bot's list. */
  bot: Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'> | null;
  /** The task's link; null for a row that opens nothing (a chat reminder). */
  href: string | null;
  selected: boolean;
  now: number;
  onPrefetch: (taskId: string) => void;
  /** Mark as done (after the hit stop); absent for a row that takes no PATCH (a chat reminder) or is closed. */
  onDone?: (task: BotTask) => void;
  onArchive?: (task: BotTask) => void;
  /** Cancel a chat reminder that has not fired; absent when the person may not. */
  onCancel?: (task: BotTask) => void;
  /** Open the task (the ⋯ menu's Open, which a menu cannot do as a link). */
  onOpen: (task: BotTask) => void;
}

/**
 * One task: two lines, 48px, a stretched link. Line 1: the title and the
 * time ("now", "9m"). Line 2: what the task is on right now (the current step,
 * shimmering while it works), its result, its question, or when it fires;
 * then, across Bots, the Bot's mark and name. No status word: the group says
 * it. On hover or focus the status glyph turns into the Mark as done
 * checkbox and the time into the ⋯ menu, in the same slots, so nothing moves.
 * A chat reminder row (`kind: 'reminder'`) is no task: no read, no menu; one that has not fired
 * takes Cancel in the time slot.
 */
export const TaskRow = memo(function TaskRow({ task, bot, href, selected, now, onPrefetch, onDone, onArchive, onCancel, onOpen }: TaskRowProps) {
  const t = useTranslations('botTasks');
  const when = useTaskWhen();
  const locale = useLocale();
  const [checking, setChecking] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const isTask = task.kind === 'task';
  const cancel = !isTask && task.status === 'scheduled' ? onCancel : undefined;
  const closed = task.state === 'done' || task.state === 'archived';
  const done = !closed && isTask ? onDone : undefined;
  const complete = () => {
    if (!done || checking) return;
    setChecking(true);
    // The hit stop: the box shows its check for a beat, then the row leaves.
    timer.current = setTimeout(() => {
      setChecking(false);
      done(task);
    }, HIT_STOP_MS);
  };
  const detail = rowDetail(task, t, when, now);
  // One line holds no markup: a summary's "[Typeover](url)" reads as its words.
  const line2 = { ...detail, text: plainTextFromMarkdown(detail.text) };
  const prefetch = () => {
    if (isTask) onPrefetch(task.task_id);
  };

  const lines = (
    <>
      <span className={cn('truncate text-sm leading-5', selected ? 'text-foreground font-medium' : 'text-foreground')}>{task.title}</span>
      {/* Line 2 keeps its height when it says nothing: the title stays on the glyph's line. */}
      <span className="text-muted-foreground flex min-h-4 min-w-0 items-center gap-1.5 text-xs leading-4">
        {line2.shimmer ? (
          <TextShimmer className="min-w-0 truncate">{line2.text}</TextShimmer>
        ) : (
          <span className={cn('min-w-0 truncate', line2.time && 'tabular-nums')}>{line2.text}</span>
        )}
        {bot ? (
          <span className="flex shrink-0 items-center gap-1">
            {line2.text ? <span aria-hidden>·</span> : null}
            <BotMarkTile bot={bot} size={14} tile={16} />
            <span className="max-w-32 truncate">{bot.name}</span>
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <li
      data-task-id={task.task_id}
      data-selected={selected || undefined}
      className={cn(
        'group/row relative flex h-13 items-center gap-3 rounded-lg px-3 transition-colors duration-(--duration-fast)',
        // Only a row that opens something answers the pointer.
        selected ? 'bg-active' : href && 'hover:bg-hover',
      )}
      onPointerEnter={prefetch}
    >
      <span className={cn(LEAD, 'relative z-10 self-start pt-2')}>
        {done ? (
          <>
            {/* The glyph rests; the checkbox takes its slot on hover, on focus within the row, or once checked. */}
            <span className={cn('group-hover/row:hidden group-focus-within/row:hidden', (checking || menuOpen) && 'hidden')}>
              <TaskStatusGlyph task={task} />
            </span>
            <Checkbox
              variant="black"
              aria-label={t('row.markDone', { title: task.title })}
              checked={checking}
              onCheckedChange={(next) => next && complete()}
              className={cn('hidden group-hover/row:flex group-focus-within/row:flex', (checking || menuOpen) && 'flex')}
            />
          </>
        ) : (
          <TaskStatusGlyph task={task} />
        )}
      </span>
      {href ? (
        <Link
          href={href}
          prefetch={false}
          aria-current={selected ? 'true' : undefined}
          onFocus={prefetch}
          className="focus-visible:after:ring-ring flex min-w-0 flex-1 flex-col justify-center gap-0.5 outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset"
        >
          {lines}
        </Link>
      ) : (
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">{lines}</span>
      )}
      <span className={cn(TIME_SLOT, 'relative z-10 self-start pt-1.5')}>
        <span className={cn('text-muted-foreground truncate text-xs whitespace-nowrap tabular-nums', isTask && 'group-hover/row:hidden group-focus-within/row:hidden', menuOpen && 'hidden')}>
          {/* A reminder's line 2 is its time: an age beside it would read as when it fires. */}
          {isTask ? <InlineMetaTime date={rowTime(task)}>{shortAge(rowTime(task), now, locale)}</InlineMetaTime> : null}
        </span>
        {isTask ? (
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('row.more', { title: task.title })}
                className={cn('hidden group-hover/row:inline-flex group-focus-within/row:inline-flex', menuOpen && 'inline-flex')}
              >
                <DotsThreeIcon weight="bold" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onOpen(task)}>{t('row.open')}</DropdownMenuItem>
              {done ? <DropdownMenuItem onSelect={complete}>{t('detail.markDone')}</DropdownMenuItem> : null}
              {onArchive && task.state !== 'archived' ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => onArchive(task)}>{t('detail.archive')}</DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : cancel ? (
          <Hint side="left" label={t('row.cancelReminder')}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('row.cancelReminderOf', { title: task.title })}
              className="opacity-0 transition-opacity duration-(--duration-fast) group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
              onClick={() => cancel(task)}
            >
              <XIcon />
            </Button>
          </Hint>
        ) : null}
      </span>
    </li>
  );
});

/** Line 2 of a row: the information the person scans for. */
function rowDetail(
  task: BotTask,
  t: ReturnType<typeof useTranslations<'botTasks'>>,
  when: ReturnType<typeof useTaskWhen>,
  now: number,
): { text: string; shimmer?: boolean; time?: boolean } {
  // A reminder that fired says when.
  if (task.kind === 'reminder' && task.status === 'done') return { text: when(task.done_at, now), time: true };
  if (task.kind === 'reminder' || task.status === 'scheduled') {
    return task.next_at ? { text: when(task.next_at, now), time: true } : { text: task.current_step ?? '' };
  }
  if (task.status === 'working') {
    if (task.current_step) return { text: task.current_step, shimmer: true };
    return { text: task.steps.length === 0 ? t('planning') : '', shimmer: task.steps.length === 0 };
  }
  if (task.status === 'needs_you') return { text: task.current_step ?? task.summary ?? t('row.waiting') };
  return { text: task.summary ?? task.current_step ?? '' };
}

/** One loading row in the loaded layout: the lead glyph, two lines of three title widths, the time slot. */
export function TaskRowSkeleton({ index }: { index: number }) {
  const widths = ['w-3/5', 'w-4/5', 'w-2/5'];
  return (
    <li aria-hidden className="flex h-13 items-center gap-3 px-3">
      <span className={cn(LEAD, 'self-start pt-2')}>
        <Skeleton className="py-0 size-4 rounded-full" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton className={cn('h-3 rounded-full py-0', widths[index % widths.length])} />
        <Skeleton className="py-0 h-2.5 rounded-full w-1/3" />
      </span>
      <span className={cn(TIME_SLOT, 'self-start pt-2')}>
        <Skeleton className="py-0 h-2.5 rounded-full w-6" />
      </span>
    </li>
  );
}
