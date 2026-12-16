'use client';

import { FunnelSimpleIcon as FunnelSimple } from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Hint } from '../../primitives/hint';
import type { ReviewItem } from './types';

export type ReviewRiskFacet = 'high' | 'medium' | 'low';
export type ReviewStateFacet = 'conflict' | 'ready' | 'nothing';
export type ReviewOutputFacet =
  | 'pdf'
  | 'doc'
  | 'sheet'
  | 'slides'
  | 'web'
  | 'image'
  | 'video'
  | 'code'
  | 'config'
  | 'other';

/** Review's filter: each facet narrows the list; an empty facet narrows nothing. */
export interface ReviewFacets {
  risk: ReviewRiskFacet[];
  state: ReviewStateFacet[];
  output: ReviewOutputFacet[];
}

export const NO_FACETS: ReviewFacets = { risk: [], state: [], output: [] };

const RISKS: ReviewRiskFacet[] = ['high', 'medium', 'low'];
const STATES: ReviewStateFacet[] = ['conflict', 'ready', 'nothing'];
const OUTPUTS: ReviewOutputFacet[] = ['pdf', 'doc', 'sheet', 'slides', 'web', 'image', 'video', 'code', 'config', 'other'];

export function facetCount(f: ReviewFacets): number {
  return f.risk.length + f.state.length + f.output.length;
}

/** The merge state of a change the server rated; null for anything else. */
function stateOf(item: ReviewItem): ReviewStateFacet | null {
  if (item.kind !== 'change') return null;
  const blocked = item.detail.blocked?.code;
  if (blocked === 'conflict') return 'conflict';
  if (blocked === 'nothing_to_merge') return 'nothing';
  return item.detail.ready ? 'ready' : null;
}

function outputsOf(item: ReviewItem): ReviewOutputFacet[] {
  return item.kind === 'change' ? (item.detail.fileKinds ?? []) : [];
}

/** True when the item passes every facet that has a value. State and Output only match changes. */
export function matchesFacets(item: ReviewItem, f: ReviewFacets): boolean {
  if (f.risk.length > 0 && !f.risk.includes(item.risk as ReviewRiskFacet)) return false;
  if (f.state.length > 0) {
    const state = stateOf(item);
    if (!state || !f.state.includes(state)) return false;
  }
  if (f.output.length > 0 && !outputsOf(item).some((k) => f.output.includes(k))) return false;
  return true;
}

/**
 * The funnel after the view in the Review breadcrumb. Three facets as
 * checkbox lists (Risk, State, Output), each row with how many items in the
 * view it would keep. The menu stays open while you pick; Clear empties it.
 * A row that would keep nothing is hidden unless checked.
 */
export function ReviewFilterMenu({
  items,
  facets,
  onChange,
  onClose,
}: {
  /** The view's items before this filter. */
  items: ReviewItem[];
  facets: ReviewFacets;
  onChange: (next: ReviewFacets) => void;
  /** The menu closed: the page may now open the first match. */
  onClose?: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.filter');
  const active = facetCount(facets);
  const count = (pred: (i: ReviewItem) => boolean) => items.filter(pred).length;
  const toggle = <K extends keyof ReviewFacets>(key: K, value: ReviewFacets[K][number]) => {
    const list = facets[key] as string[];
    const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
    onChange({ ...facets, [key]: next });
  };
  // A row that would keep nothing is hidden, unless it is checked.
  const risks = RISKS.filter((r) => count((i) => i.risk === r) > 0 || facets.risk.includes(r));
  const states = STATES.filter((s) => count((i) => stateOf(i) === s) > 0 || facets.state.includes(s));
  const outputs = OUTPUTS.filter((k) => count((i) => outputsOf(i).includes(k)) > 0 || facets.output.includes(k));

  const row = <K extends keyof ReviewFacets>(key: K, value: ReviewFacets[K][number], n: number) => (
    <DropdownMenuCheckboxItem
      key={value}
      data-facet={`${key}:${value}`}
      checked={(facets[key] as string[]).includes(value)}
      onCheckedChange={() => toggle(key, value)}
      // Stay open: several facets are picked in one go.
      onSelect={(e) => e.preventDefault()}
    >
      {t(`${key}.${value}` as never)}
      <span className="text-muted-foreground ml-auto pl-4 text-xs tabular-nums">{n > 99 ? '99+' : n}</span>
    </DropdownMenuCheckboxItem>
  );

  return (
    <DropdownMenu onOpenChange={(open) => !open && onClose?.()}>
      <Hint label={t('title')} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size={active > 0 ? 'sm' : 'icon-sm'}
            data-testid="review-filter"
            aria-label={active > 0 ? t('active', { count: active }) : t('title')}
            className={cn(
              'data-[state=open]:bg-accent shrink-0',
              active > 0 ? 'text-foreground gap-1 px-1.5' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <FunnelSimple className="size-4" />
            {active > 0 ? <CountBadge count={active} /> : null}
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel>{t('risk.title')}</DropdownMenuLabel>
        {risks.map((r) => row('risk', r, count((i) => i.risk === r)))}
        {states.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('state.title')}</DropdownMenuLabel>
            {states.map((s) => row('state', s, count((i) => stateOf(i) === s)))}
          </>
        ) : null}
        {outputs.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('output.title')}</DropdownMenuLabel>
            {outputs.map((k) => row('output', k, count((i) => outputsOf(i).includes(k))))}
          </>
        ) : null}
        {active > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="review-filter-clear" onSelect={() => onChange(NO_FACETS)}>
              {t('clear')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
