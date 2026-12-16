'use client';

/**
 * The content column of an account pane in Workspace settings
 * (`/workspaces/<id>/admin/<section>`), right of the settings rail.
 *
 * A centred column (`max-w-2xl` by default) whose first block is the page
 * title and its one-line description, followed by the section's own panels.
 * Every Workspace settings page shares the gutter and the title rung
 * (`SettingsPageHeader`). Inside Workspace settings the title is the rail
 * row's label.
 *
 * Below `md` the sidebar is a sheet, so the pane also carries a 48px row with
 * the one "back" link; on desktop the sidebar answers that question and the
 * row is not rendered — the column takes the same 48px as top padding instead,
 * so the title sits at one height on every viewport.
 */

import { ArrowLeftIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { Button } from '@kortix/ui/button';
import { SettingsPageHeader } from '@kortix/ui/settings-section-header';
import { Skeleton } from '@kortix/ui/skeleton';
import { SettingsRowsSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import { cn } from '@kortix/ui';

import type { HubTarget } from '@kortix/ui/internal/stores/account-panel-store';

import { HubLink } from '@kortix/ui/internal/account-hub/account-hub-location';
import type { AccountPaneWidth } from '@kortix/ui/internal/account-hub/sections';

const WIDTH_CLASS: Record<AccountPaneWidth, string> = {
  default: 'max-w-2xl',
  wide: 'max-w-3xl',
  // The library pages' column (`CapabilityPageShell`): the title sits at the same x as on Agents.
  list: 'max-w-5xl',
  full: 'max-w-6xl',
  fluid: 'max-w-none',
};

export interface AccountPaneProps {
  /** The one way out of this pane — rendered below `md` only, where the
   *  sidebar is a sheet. Omit on the pane that IS the way out. */
  back?: { to: HubTarget; label: string };
  title?: ReactNode;
  description?: ReactNode;
  /** One control, right of the title. */
  action?: ReactNode;
  width?: AccountPaneWidth;
  /**
   * Drawn under a project pane in the same section (General, Git repo): no
   * padding and no title of its own, the project pane's column holds both.
   */
  companion?: boolean;
  className?: string;
  children?: ReactNode;
}

export function AccountPane({
  back,
  title,
  description,
  action,
  width = 'default',
  companion = false,
  className,
  children,
}: AccountPaneProps) {
  if (companion) {
    return <div className={cn('@container mx-auto w-full space-y-10', WIDTH_CLASS[width], className)}>{children}</div>;
  }
  return (
    <div className={cn('flex w-full flex-col', className)}>
      {back ? (
        <div className="flex h-12 shrink-0 items-center px-4 md:hidden">
          <Button
            asChild
            variant="ghost"
            className="text-muted-foreground hover:text-foreground -ml-2 gap-1 text-xs"
          >
            <HubLink to={back.to}>
              <ArrowLeftIcon className="size-3.5 shrink-0" />
              {back.label}
            </HubLink>
          </Button>
        </div>
      ) : null}
      <div
        className={cn(
          'px-4 pb-12',
          // `sm:px-12` on every pane. The Members table hangs its select gutter
          // and hover fill `9` steps outside the content edge (`member-table.tsx`);
          // `px-9` left nothing between that fill and the sidebar border.
          'sm:px-12',
          back ? 'md:pt-12' : 'pt-12',
        )}
      >
        {/* A table or list pane is a working page: its toolbar sits close under the title. */}
        <div
          className={cn(
            // A container: the members grid follows the pane's width, not the
            // viewport (the app sidebar and the settings rail sit beside it).
            '@container mx-auto w-full',
            width === 'fluid' || width === 'list' ? 'space-y-5' : 'space-y-10',
            WIDTH_CLASS[width],
          )}
        >
          {title ? <SettingsPageHeader title={title} description={description} action={action} /> : null}
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * The pane's loading shape for a form pane: the title block (when the route
 * does not know its title yet), one group of rows, then a section label over
 * a second group. The rows are `SettingsRowsSkeleton`, drawn in the same group
 * container as `SettingsRowGroup`, so the hand-over paints in place.
 */
export function AccountPaneSkeleton({ withTitle = false }: { withTitle?: boolean }) {
  return (
    <div className="space-y-10" aria-hidden>
      {withTitle ? (
        <div className="space-y-2">
          <Skeleton className="h-7 w-40 rounded-lg py-0" />
          <Skeleton className="h-4 w-64 rounded-lg py-0" />
        </div>
      ) : null}
      <SettingsRowsSkeleton rows={2} />
      <section className="space-y-3">
        <div className="space-y-1.5">
          <Skeleton className="h-3.5 w-20 rounded-md py-0" />
          <Skeleton className="h-3 w-56 rounded-md py-0" />
        </div>
        <SettingsRowsSkeleton rows={4} />
      </section>
    </div>
  );
}
