'use client';

import {
  CaretDownIcon as CaretDown,
  CheckCircleIcon as CheckCircle,
  HourglassIcon as Hourglass,
  QuestionIcon as Question,
  TrayIcon as Tray,
} from '@phosphor-icons/react';
import type { ComponentType } from 'react';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import type { ReviewSegment } from './types';

/** A view of the Review page: one segment of the inbox, or the questions agents ask. */
export type ReviewPageView = ReviewSegment | 'questions';

export type RecentReviewItem = { id: string; number?: number | null; title: string };

const VIEWS: { value: ReviewPageView; icon: ComponentType<{ className?: string }> }[] = [
  { value: 'needs_you', icon: Tray },
  { value: 'questions', icon: Question },
  { value: 'waiting', icon: Hourglass },
  { value: 'done', icon: CheckCircle },
];

/**
 * The view segment of the Review breadcrumb: "Review / Needs you ▾ / #145".
 * Its menu switches the view and reopens a recently viewed item. A count shows
 * only where the server gives the total, never a count of one loaded page.
 */
export function ReviewViewMenu({
  view,
  onViewChange,
  counts,
  hasQuestions,
  recent = [],
  onOpenRecent,
}: {
  view: ReviewPageView;
  onViewChange: (view: ReviewPageView) => void;
  counts: Partial<Record<ReviewPageView, number>>;
  /** Questions is a view only where the host shows agents' questions. */
  hasQuestions: boolean;
  recent?: readonly RecentReviewItem[];
  onOpenRecent?: (id: string) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewPage');
  // An empty view is not offered: Questions, Waiting and Done show only when
  // they hold something. Needs you, the home view, and the open view stay.
  const views = VIEWS.filter(
    (v) =>
      (v.value !== 'questions' || hasQuestions) &&
      (v.value === 'needs_you' || v.value === view || counts[v.value] === undefined || counts[v.value]! > 0),
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          data-testid="review-view-menu"
          className="text-foreground data-[state=open]:bg-accent -mx-1 shrink-0 text-sm font-normal select-none"
        >
          {t(`view.${view}`)}
          <CaretDown data-icon="inline-end" className="text-muted-foreground size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        <DropdownMenuRadioGroup value={view} onValueChange={(v) => onViewChange(v as ReviewPageView)}>
          {views.map(({ value, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value} data-view={value} className="gap-2">
              <Icon className="text-muted-foreground size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t(`view.${value}`)}</span>
              {counts[value] ? (
                <span className="text-muted-foreground text-xs tabular-nums">
                  {counts[value]! > 99 ? '99+' : counts[value]}
                </span>
              ) : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {recent.length > 0 && onOpenRecent ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('recent')}</DropdownMenuLabel>
            {recent.map((item) => (
              <DropdownMenuItem
                key={item.id}
                data-recent-id={item.id}
                className="gap-2"
                onSelect={() => onOpenRecent(item.id)}
              >
                {item.number != null ? (
                  <span className="text-muted-foreground shrink-0 tabular-nums">#{item.number}</span>
                ) : null}
                <span className="min-w-0 truncate">{item.title}</span>
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
