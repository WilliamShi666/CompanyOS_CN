'use client';

import { MagnifyingGlassIcon as Search, DotsThreeVerticalIcon as PanelIcon } from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';

export const REVIEW_PEEK_SEARCH_ID = 'review-peek-search';

/**
 * The Review page's list toggle. It always shows, just below the bar at the
 * top left: it opens and closes the list pane beside the open change.
 */
export function ReviewListToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const t = useTranslations('hardcodedUi.reviewPage.peek');
  const label = open ? t('hide') : t('show');
  return (
    <Hint label={label}>
      <Button
        variant={open ? 'ghost' : 'outline'}
        size="icon-sm"
        data-testid="review-peek-open"
        aria-label={label}
        aria-pressed={open}
        aria-keyshortcuts="/"
        onClick={onToggle}
        className="text-muted-foreground hover:text-foreground hit-area-2 shrink-0"
      >
        <PanelIcon weight="bold" className="size-4" />
      </Button>
    </Hint>
  );
}

/**
 * The Review page's list pane: a search field over the view as filtered. It
 * sits left of the open change in a resizable split.
 */
export function ReviewListPane({
  query,
  onQueryChange,
  children,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  children: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.peek');
  return (
    <section aria-label={t('title')} data-testid="review-peek" className="flex h-full min-h-0 flex-col">
      <div className="border-border flex h-12 shrink-0 items-center border-b pr-2 pl-11">
        <InputGroupSearch className="w-full">
          <InputGroupSearchIcon>
            <Search />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            id={REVIEW_PEEK_SEARCH_ID}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              // Esc in the field clears the search first, then leaves the field.
              if (e.key !== 'Escape') return;
              e.preventDefault();
              if (query) onQueryChange('');
              else e.currentTarget.blur();
            }}
            placeholder={t('search')}
            aria-label={t('search')}
            variant="popover"
            size="md"
          />
        </InputGroupSearch>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pt-1">{children}</div>
    </section>
  );
}
