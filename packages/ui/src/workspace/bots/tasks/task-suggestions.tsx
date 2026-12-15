'use client';

import type { Bot, BotTask } from '@kortix/sdk';
import { BOT_SUGGESTIONS_WAIT_MS } from '@kortix/sdk/react';
import { ArrowsClockwiseIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Close } from '../../../icons/close';
import { Button } from '../../../primitives/button';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { TextShimmer } from '../../../primitives/text-shimmer';
import { Skeleton } from '../../../primitives/skeleton';
import { plainTextFromMarkdown } from '../../../markdown/inline-code-text';
import { UiLink as Link } from '../../../providers/ui-provider';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import { botAnsweredSince, suggestionAppList, suggestionReason, suggestionWaitOver, type BotPostMark } from './task-model';
import { LEAD } from './task-row';
import { TaskStatusGlyph } from './task-status';

/** How often the wait checks whether it is over. */
const ASK_TICK_MS = 1_000;

/** Rows a loading list draws. */
const SKELETON_ROWS = 3;
/** A second Start or dismiss this soon after one is the same double-click landing on the row that moved up: it is dropped. */
const REPEAT_GUARD_MS = 500;

export interface SuggestionWait {
  /** The Bot looks for suggestions right now. */
  waiting: boolean;
  /** The last request of this page ended with no new suggestion. */
  foundNone: boolean;
}

/**
 * The wait for the suggestions this page asked for. `requestedAt` is when it
 * asked (`useBotSuggestionsRequestedAt`; the SDK re-reads the list every 5 s
 * from then). The wait ends `SUGGESTION_QUIET_MS` after the last new
 * suggestion, or `BOT_SUGGESTIONS_WAIT_MS` after the request with none: then
 * `foundNone` says so until the next request. `count` is the number of
 * suggestions on screen. `post`: the Bot's newest post in its chat, where the
 * chat is on screen: its answer to the request ends the wait one list read
 * later, so a Bot that found nothing does not keep the page waiting.
 */
export function useSuggestionWait(requestedAt: number | null, count: number, post: BotPostMark | null = null): SuggestionWait {
  // A request older than the wait when this view mounts is over: no "looking" line flashes.
  const [mountedAt] = useState(() => Date.now());
  const [ended, setEnded] = useState<{ requestedAt: number; grew: boolean } | null>(null);
  const seen = useRef({ count, grewAt: 0 });
  useEffect(() => {
    if (count > seen.current.count) seen.current.grewAt = Date.now();
    seen.current.count = count;
  }, [count]);
  // The Bot's newest post when this page asked, and when a later one was first seen.
  const answer = useRef({ requestedAt, baseSeq: post?.seq ?? 0, at: 0 });
  useEffect(() => {
    if (answer.current.requestedAt !== requestedAt) answer.current = { requestedAt, baseSeq: post?.seq ?? 0, at: 0 };
    else if (requestedAt !== null && !answer.current.at && botAnsweredSince(post, answer.current.baseSeq, requestedAt)) answer.current.at = Date.now();
  }, [requestedAt, post]);
  const over = requestedAt !== null && ended?.requestedAt === requestedAt;
  const waiting = requestedAt !== null && !over && !suggestionWaitOver(requestedAt, 0, mountedAt, BOT_SUGGESTIONS_WAIT_MS);
  useEffect(() => {
    if (!waiting || requestedAt === null) return;
    const timer = setInterval(() => {
      const answeredAt = answer.current.requestedAt === requestedAt ? answer.current.at : 0;
      if (suggestionWaitOver(requestedAt, seen.current.grewAt, Date.now(), BOT_SUGGESTIONS_WAIT_MS, answeredAt)) setEnded({ requestedAt, grew: seen.current.grewAt > requestedAt });
    }, ASK_TICK_MS);
    return () => clearInterval(timer);
  }, [waiting, requestedAt]);
  return { waiting, foundNone: over && !ended.grew };
}

/**
 * "Suggest more tasks", at the end of the Suggested tab's row while it has
 * rows: the Bot looks again at what it can reach (the connected apps, its
 * folder, the chat). While it looks the button rests, disabled: the line
 * under the rows is the one thing that moves.
 */
export function SuggestButton({ botName, waiting, onAsk }: { botName: string; waiting: boolean; onAsk: () => void }) {
  const t = useTranslations('botTasks.suggested');
  const label = waiting ? t('looking', { bot: botName }) : t('askBot');
  return (
    <Hint side="bottom" label={label}>
      <Button variant="ghost" size="icon" aria-label={label} aria-busy={waiting || undefined} disabled={waiting} onClick={onAsk}>
        {waiting ? <Loading /> : <ArrowsClockwiseIcon />}
      </Button>
    </Hint>
  );
}

export interface SuggestionListProps {
  tasks: readonly BotTask[];
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  /** The Bot that is asked, by name; null: there is no Bot to ask. */
  botName: string | null;
  /** The Bot looks for suggestions right now. */
  waiting: boolean;
  /** The last request ended with no new suggestion: the empty state says so. */
  foundNone: boolean;
  /** The connected apps the Bot looks through, by name; empty when the server named none. */
  apps: readonly string[];
  /** The last request found no connected app: there is nothing to look through. */
  noApps: boolean;
  /** Opens where the person connects an app to the Bot. Absent: they may not. */
  onConnect?: () => void;
  onAsk: () => void;
  onStart: (task: BotTask) => void;
  onDismiss: (task: BotTask) => void;
  /** The Bot of a row in a cross-Bot list; null on one Bot's list. */
  botOf: (task: BotTask) => Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'> | null;
  /** The link that opens a suggestion in the detail. */
  hrefOf: (task: BotTask) => string;
  /** The open task, drawn selected. */
  selected: string | null;
  onPrefetch: (taskId: string) => void;
}

/**
 * The Suggested tab: what the Bot proposes, one row each (the task, why, and
 * Start). Nothing runs until the person starts it. The four states keep the
 * list's place: skeleton rows, the error, the empty state with "Suggest
 * tasks", the rows. While the Bot looks, one line says so under the rows and
 * names the connected apps it looks through; a request that found nothing
 * says that in the empty state, and a Bot with no connected app gets
 * "Connect an app" there. One live
 * region, always mounted, reads both to a screen reader.
 */
export function SuggestionList({ tasks, loading, failed, onRetry, botName, waiting, foundNone, apps, noApps, onConnect, onAsk, onStart, onDismiss, botOf, hrefOf, selected, onPrefetch }: SuggestionListProps) {
  const t = useTranslations('botTasks');
  // One action per beat: the row under the pointer changes as soon as a row leaves.
  const acted = useRef(0);
  const once = (act: (task: BotTask) => void) => (task: BotTask) => {
    const now = Date.now();
    if (now - acted.current < REPEAT_GUARD_MS) return;
    acted.current = now;
    act(task);
  };
  const unconnected = noApps && tasks.length === 0 && !!botName;
  const none = foundNone && !unconnected && tasks.length === 0 && !!botName;
  const looking = !botName ? '' : apps.length > 0 ? t('suggested.lookingIn', { bot: botName, apps: suggestionAppList(apps) }) : t('suggested.looking', { bot: botName });
  const announce = waiting && botName ? looking : unconnected ? t('suggested.noAppsTitle') : none ? t('suggested.noneTitle') : '';
  let body: ReactNode;
  if (loading) {
    body = (
      <ul aria-busy aria-label={t('tabs.suggested')} className="px-1.5">
        {Array.from({ length: SKELETON_ROWS }, (_, index) => (
          <SuggestionRowSkeleton key={index} index={index} />
        ))}
      </ul>
    );
  } else if (failed) {
    body = (
      <ErrorState
        size="sm"
        className="py-12"
        title={t('loadFailed')}
        description={t('loadFailedDescription')}
        action={
          <Button variant="outline" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (tasks.length === 0 && waiting && botName) {
    body = (
      <div className="px-1.5">
        <LookingRows text={looking} rows={3} />
      </div>
    );
  } else if (unconnected && botName) {
    body = (
      <EmptyState
        size="sm"
        className="py-12"
        title={t('suggested.noAppsTitle')}
        description={t('suggested.noAppsDescription', { bot: botName })}
        action={
          <Button variant="outline" onClick={onConnect ?? onAsk}>
            {onConnect ? t('suggested.connect') : t('suggested.ask')}
          </Button>
        }
      />
    );
  } else if (tasks.length === 0) {
    body = (
      <EmptyState
        size="sm"
        className="py-12"
        title={none ? t('suggested.noneTitle') : t('suggested.emptyTitle')}
        description={botName ? t(none ? 'suggested.noneDescription' : 'suggested.emptyDescription', { bot: botName }) : undefined}
        action={
          botName ? (
            <Button variant="outline" onClick={onAsk}>
              {t('suggested.ask')}
            </Button>
          ) : undefined
        }
      />
    );
  } else {
    body = (
      <div className="px-1.5 pb-6">
        <ul aria-label={t('tabs.suggested')}>
          {tasks.map((task) => (
            <SuggestionRow
              key={task.task_id}
              task={task}
              bot={botOf(task)}
              href={hrefOf(task)}
              selected={task.task_id === selected}
              onPrefetch={onPrefetch}
              onStart={once(onStart)}
              onDismiss={once(onDismiss)}
            />
          ))}
        </ul>
        {waiting && botName ? <LookingRows text={looking} rows={1} /> : null}
      </div>
    );
  }
  return (
    <>
      <p role="status" className="sr-only">
        {announce}
      </p>
      {body}
    </>
  );
}

/**
 * The Bot looks for suggestions: one shimmering line that says where it looks,
 * on the rows' name edge, then placeholder rows in the loaded layout where the
 * new suggestions land. Under existing rows one placeholder says "more are coming".
 */
function LookingRows({ text, rows }: { text: string; rows: number }) {
  return (
    <div aria-hidden>
      <div className="flex h-8 items-center gap-3 px-3">
        <span className={LEAD} />
        <TextShimmer className="min-w-0 truncate text-sm leading-5">{text}</TextShimmer>
      </div>
      <ul>
        {Array.from({ length: rows }, (_, index) => (
          <SuggestionRowSkeleton key={index} index={index} />
        ))}
      </ul>
    </div>
  );
}

/** One loading suggestion in the loaded layout: the lead glyph, two lines of three title widths, the Start pill. */
function SuggestionRowSkeleton({ index }: { index: number }) {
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
      <Skeleton className="py-0 h-6 w-13 shrink-0 rounded-lg" />
    </li>
  );
}

/**
 * One suggestion, in the task row's two lines and on its grid: the task, then
 * why (and, across Bots, whose it is). The row opens the suggestion in the
 * detail (its plan and Start task); Start on the row starts it without
 * opening it. The dismiss shows on hover, on focus and on touch, in a slot
 * of its own, so nothing moves. After Start or dismiss, focus moves to the
 * next suggestion (else the one before).
 */
export function SuggestionRow({
  task,
  bot,
  href,
  selected,
  onPrefetch,
  onStart,
  onDismiss,
}: {
  task: BotTask;
  bot: Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'> | null;
  href: string;
  selected: boolean;
  onPrefetch: (taskId: string) => void;
  onStart: (task: BotTask) => void;
  onDismiss: (task: BotTask) => void;
}) {
  const t = useTranslations('botTasks.suggested');
  const reason = plainTextFromMarkdown(suggestionReason(task) ?? '');
  const act = (action: (task: BotTask) => void) => (event: MouseEvent<HTMLButtonElement>) => {
    // Before the row leaves: its neighbour takes the focus this button holds.
    const row = event.currentTarget.closest('li');
    const neighbour = row?.nextElementSibling ?? row?.previousElementSibling;
    neighbour?.querySelector<HTMLElement>('[data-row-focus]')?.focus({ preventScroll: true });
    action(task);
  };
  return (
    <li
      data-task-id={task.task_id}
      data-selected={selected || undefined}
      className={cn('group/row relative flex h-13 items-center gap-3 rounded-lg px-3 transition-colors duration-(--duration-fast)', selected ? 'bg-active' : 'hover:bg-hover')}
      onPointerEnter={() => onPrefetch(task.task_id)}
    >
      <span className={cn(LEAD, 'self-start pt-2')}>
        <TaskStatusGlyph task={task} />
      </span>
      <Link
        href={href}
        prefetch={false}
        aria-current={selected ? 'true' : undefined}
        onFocus={() => onPrefetch(task.task_id)}
        className="focus-visible:after:ring-ring flex min-w-0 flex-1 flex-col justify-center gap-0.5 outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset"
      >
        <span className={cn('text-foreground truncate text-sm leading-5', selected && 'font-medium')}>{task.title}</span>
        <span className="text-muted-foreground flex min-h-4 min-w-0 items-center gap-1.5 text-xs leading-4">
          {reason ? <span className="min-w-0 truncate">{reason}</span> : null}
          {bot ? (
            <span className="flex shrink-0 items-center gap-1">
              {reason ? <span aria-hidden>·</span> : null}
              <BotMarkTile bot={bot} size={14} tile={16} />
              <span className="max-w-32 truncate">{bot.name}</span>
            </span>
          ) : null}
        </span>
      </Link>
      <span className="relative z-10 flex shrink-0 items-center gap-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('dismiss', { title: task.title })}
          className="opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
          onClick={act(onDismiss)}
        >
          <Close />
        </Button>
        <Button data-row-focus variant="secondary" size="xs" aria-label={t('startTask', { title: task.title })} onClick={act(onStart)}>
          {t('start')}
        </Button>
      </span>
    </li>
  );
}
