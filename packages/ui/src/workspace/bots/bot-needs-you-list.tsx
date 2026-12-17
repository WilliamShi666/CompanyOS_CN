'use client';

import { useNeedsYou } from '@kortix/sdk/react';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { ErrorState } from '../../primitives/error-state';
import { Skeleton } from '../../primitives/skeleton';
import { UiLink as Link } from '../../providers/ui-provider';
import { needsYouHref } from './bot-needs-you-section';

const ROW = 'flex min-w-0 flex-col gap-0.5 rounded-lg px-2 py-2';

/**
 * What one Agent waits on the viewer for, newest first: its questions,
 * permissions, approvals, reviews and tasks ready for review (the workspace's
 * Needs you feed, kept to this Agent). A row opens the place that answers it.
 */
export function BotNeedsYouList({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage.inbox');
  const locale = useLocale();
  const feed = useNeedsYou(projectId, { bot: botId });
  const items = (feed.data?.items ?? []).filter((item) => item.bot_id === botId);

  if (feed.isLoading) {
    return (
      <div aria-busy className="flex flex-col gap-px px-2">
        {['w-40', 'w-56', 'w-32'].map((width) => (
          <div key={width} aria-hidden className={ROW}>
            <Skeleton className={`h-3.5 rounded-md py-0 ${width}`} />
            <Skeleton className="h-3 w-24 rounded-md py-0" />
          </div>
        ))}
      </div>
    );
  }
  if (feed.isError && items.length === 0) return <ErrorState size="sm" title={t('loadFailed')} />;
  if (items.length === 0) return <p className="text-muted-foreground px-4 py-2 text-sm">{t('emptyTitle')}</p>;

  return (
    <ul className="flex flex-col gap-px px-2 pb-4">
      {items.map((item) => {
        // An ask of this chat links to the Agent page: its card is at the end of the chat, and a person never opens the session.
        const href = needsYouHref(projectId, item);
        const body = (
          <>
            <span className="text-foreground truncate text-sm">{item.title}</span>
            <span className="text-muted-foreground truncate text-xs tabular-nums">
              {[item.detail?.trim() || null, relativeTime(item.created_at, locale)].filter(Boolean).join(' · ')}
            </span>
          </>
        );
        return (
          <li key={item.id}>
            {href ? (
              <Link href={href} className={`${ROW} hover:bg-hover focus-visible:ring-ring duration-fast transition-colors outline-none focus-visible:ring-2`}>
                {body}
              </Link>
            ) : (
              <div className={ROW}>{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
