'use client';

import { ClockIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Dotm3x3_19 } from '../../primitives/dot-matrix/dotm-3x3-19';
import { UiLink as Link } from '../../providers/ui-provider';
import type { ChatTask } from './bot-conversation-items';
import { elapsedMinutes } from './bot-nav-model';
import { useMinuteClock } from './bot-sessions-section';

/** Rows before the rest folds behind "Show n more": what runs at once, and the next in line. */
const SHOWN = 6;

const ROW =
  'hover:bg-background focus-visible:ring-ring flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-sm outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2';

/**
 * Everything the Agent has in progress in a chat, at the end of it: one row
 * each, working ones first, then those that wait to start. A row opens its
 * thread, or the session the Agent started. A finished one leaves the list.
 */
export function ChatTaskList({
  tasks,
  projectId,
  onOpenThread,
  className,
}: {
  tasks: readonly ChatTask[];
  projectId: string | null | undefined;
  onOpenThread?: (rootId: string) => void;
  className?: string;
}) {
  const t = useTranslations('botPage.chat');
  const nav = useTranslations('bots.nav');
  const now = useMinuteClock(true);
  const [all, setAll] = useState(false);
  const working = tasks.filter((task) => task.state === 'working').length;
  const waiting = tasks.length - working;
  const summary = [working ? t('workingCount', { count: working }) : null, waiting ? t('waitingCount', { count: waiting }) : null].filter(Boolean).join(', ');
  const rest = tasks.length - SHOWN;
  const shown = all || rest <= 0 ? tasks : tasks.slice(0, SHOWN);

  const state = (task: ChatTask) => {
    if (task.state === 'waiting') return t('waitingToStart');
    const minutes = elapsedMinutes(task.since, now);
    return minutes < 60 ? nav('minutes', { minutes }) : nav('hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  };

  return (
    <section aria-label={summary} className={cn('bg-secondary w-96 max-w-full min-w-0 rounded-2xl p-1.5', className)}>
      <p role="status" className="text-muted-foreground px-2 pt-1 pb-1.5 text-xs tabular-nums">
        {summary}
      </p>
      <ul className="flex flex-col">
        {shown.map((task) => {
          const title = task.title || nav('untitledTask');
          const content = (
            <>
              <span aria-hidden className="flex w-4 shrink-0 justify-center">
                {task.state === 'working' ? <Dotm3x3_19 size={14} /> : <ClockIcon className="text-muted-foreground size-3.5" />}
              </span>
              <span className={cn('min-w-0 flex-1 truncate', task.state === 'waiting' && 'text-muted-foreground')} title={title}>
                {title}
              </span>
              {task.state === 'working' ? <span className="sr-only">{t('threadWorking')}</span> : null}
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{state(task)}</span>
            </>
          );
          const { rootId, sessionId } = task;
          return (
            <li key={task.key}>
              {rootId !== null ? (
                <button type="button" className={ROW} onClick={() => onOpenThread?.(rootId)}>
                  {content}
                </button>
              ) : projectId && sessionId ? (
                <Link href={uiRoutes().session(projectId, sessionId)} className={ROW}>
                  {content}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
      {rest > 0 ? (
        <Button variant="ghost" size="sm" aria-expanded={all} className="text-muted-foreground" onClick={() => setAll(!all)}>
          {all ? t('showFewer') : t('showMore', { count: rest })}
        </Button>
      ) : null}
    </section>
  );
}
