'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { CardsThreeIcon, CirclesThreePlusIcon, DotsThreeIcon, GitPullRequestIcon, MagnifyingGlassIcon, PushPinSlashIcon } from '@phosphor-icons/react';
import { useState, type MouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { SidebarGlyph as PanelLeft } from '../../icons/sidebar-toggle';
import { Home } from '../../internal/icons/home';
import { useReviewNeedsYouCount } from '../../internal/hooks/use-review-session-summary';
import { CustomizeGlyph, useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { adminPath, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../primitives/context-menu';
import { CountBadge } from '../../primitives/count-badge';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { KortixLogo } from '../../primitives/kortix-logo';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { useArtifactsRowVisible } from './footer/project-apps-nav';
import { ProjectNavItems } from './project-nav-items';
import { isRailPanelPage, type RailPanelPage } from './rail-page-panel';
import { PinnedRailItem, useRailPins, type PinnablePage } from './rail-pins';
import { AgentIcon } from '../../icons';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const modSymbol = isMac ? '⌘' : 'Ctrl';
/** Every rail control: Button size `icon` (`size-8`), `rounded-lg`, with a ~17px glyph (`size-4.5`). */
// `!`: Button's own `[&_svg:not([class*='size-'])]:size-4` is more specific and kept every
// Phosphor glyph at its own size while Home (which carries a size class) took ours.
export const RAIL_CONTROL = 'shrink-0 rounded-lg [&_svg]:size-4.5!';
/** The gap between a `size-9` rail item and its name; a `size-8` control adds 2px so every name starts at one x. */
export const RAIL_HINT_OFFSET = 10;

const under = (pathname: string | null | undefined, href: string | null) => {
  if (!pathname || !href) return false;
  const path = href.split('?')[0]!;
  return pathname === path || pathname.startsWith(`${path}/`);
};

/**
 * The project's icon rail (desktop, flag `sidebar_rail`): fixed at the
 * window's left edge beside the sidebar panel, on screen whether the panel is
 * open or not.
 *
 * Top: the Kortix logo (a mark, not a control), then Home, Agents,
 * Artifacts and Review, each only where the workspace offers its page. Review
 * carries an orange corner dot while something waits on the viewer; the count
 * is in its name. Then the pages pinned from More, then More (⋯): Search,
 * Spaces, Drive, Apps, Goals and Memory, with a pin on Drive, Apps and Goals
 * that puts the page on the rail (kept per workspace in this browser;
 * right-click or double-click a pinned page to hide it). Bottom: Help,
 * Customize and the panel toggle. The toggle hides the panel, never the rail.
 *
 * Hovering Home shows the panel on the sessions, Agents on the agents,
 * Artifacts on the artifacts, a pinned Apps or Goals on its items and
 * Customize on the workspace settings list.
 * Collapsed, the hover peeks the panel; docked open, it swaps the panel's
 * list until the pointer leaves the rail and the panel.
 */
export function ProjectRail({
  projectId,
  onOpenSearch,
  help,
  settingsOpen,
  onPeek,
  onPreviewEnter,
  onPreviewLeave,
}: {
  projectId: string;
  /** A hover on Home, Agents, Artifacts or Customize: the panel shows that list. */
  onPeek: (section: 'home' | 'spaces' | 'customize' | RailPanelPage) => void;
  /** Docked open: a hover on one of those items starts the panel's list preview. */
  onPreviewEnter: () => void;
  /** Docked open: the pointer left the item; the preview ends unless it reaches the panel. */
  onPreviewLeave: () => void;
  onOpenSearch?: () => void;
  /** The help menu's own icon trigger (apps/web passes `HelpMenu`). */
  help?: ReactNode;
  /** The route is workspace settings: Customize is the current item. */
  settingsOpen: boolean;
}) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const tArtifacts = useTranslations('artifacts');
  const { state, toggleSidebar, peekEnter, peekLeave } = useSidebar();
  const pathname = useUiPathname();
  const collapsed = state === 'collapsed';
  /** The pointer handlers that show the panel on one list: peek when collapsed, preview when docked open. */
  const hoverShows = (section: 'home' | 'customize' | RailPanelPage) => ({
    onPointerEnter: () => {
      onPeek(section);
      (collapsed ? peekEnter : onPreviewEnter)();
    },
    onPointerLeave: collapsed ? peekLeave : onPreviewLeave,
  });

  const access = useCapabilityAccess(projectId);
  const settled = access.settled;
  // Agents: the v2 Agents page (`kortix_v2_ux`); without it, the agents settings page.
  const botOn = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  const botHref = botOn ? (uiRoutes().bots?.(projectId) ?? null) : null;
  const agentsHref = botHref ?? (settled && access.tabs.includes('agent') ? adminPath(projectId, 'agents') : null);
  const onAgents = botHref ? under(pathname, botHref) : under(pathname, agentsHref);
  const customizeHref = settled && access.tabs.length > 0 ? adminPath(projectId) : null;
  const artifactsHref = useArtifactsRowVisible(projectId) ? uiRoutes().artifacts(projectId) : null;
  const reviewPage = reviewHref(projectId);
  const reviewLink = reviewPage && settled && access.tabs.includes('review') ? reviewPage : null;
  const onArtifacts = under(pathname, artifactsHref);
  const railPins = useRailPins(projectId);
  const onReview = under(pathname, reviewLink);
  const onHome = !settingsOpen && !onAgents && !onArtifacts && !onReview && !under(pathname, uiRoutes().apps(projectId));

  return (
    <nav aria-label={tRail('navigation')} className="flex h-full w-full flex-col items-center gap-1 py-2">
      {/* The desktop app's window controls sit in the top-left band (0 on the web): the rail starts below it. */}
      <div aria-hidden className="h-(--kx-titlebar-inset) shrink-0" />
      <div className="text-foreground mb-1 flex size-8 shrink-0 items-center justify-center" aria-hidden>
        <KortixLogo variant="icon" size={18} />
      </div>
      <RailButton label={tRail('home')} href={uiRoutes().project(projectId)} current={onHome} {...hoverShows('home')}>
        <Home />
      </RailButton>
      {agentsHref ? (
        <RailButton
          label={tRail('bot')}
          href={agentsHref}
          current={onAgents}
          {...(botHref ? hoverShows('bots') : {})}
        >
          <AgentIcon />
        </RailButton>
      ) : null}
      {artifactsHref ? (
        <RailButton label={tArtifacts('title')} href={artifactsHref} current={onArtifacts} {...hoverShows('artifacts')}>
          <CardsThreeIcon />
        </RailButton>
      ) : null}
      {reviewLink ? <RailReviewButton projectId={projectId} href={reviewLink} current={onReview} /> : null}
      {/* The pages pinned from More, in pin order. Review has its own button. */}
      {railPins.pins
        .filter((id) => id !== 'review')
        .map((id) => (
          <PinnedRailPage key={id} projectId={projectId} id={id} onUnpin={() => railPins.toggle(id)} hoverShows={hoverShows} />
        ))}
      <RailMoreMenu projectId={projectId} onOpenSearch={onOpenSearch} pin={railPins} />

      <div className="mt-auto flex flex-col items-center gap-1">
        {/* The help menu brings its own trigger: sized here to match the rail. */}
        {help ? <div className="[&_button]:size-8 [&_button]:rounded-lg [&_svg]:size-4.5!">{help}</div> : null}
        {customizeHref ? (
          <RailButton
            label={t('customize')}
            href={customizeHref}
            current={settingsOpen && !onAgents}
            {...hoverShows('customize')}
          >
            <CustomizeGlyph />
          </RailButton>
        ) : null}
        <RailButton
          label={
            <span className="flex items-center gap-1.5">
              {collapsed ? t('pin') : t('collapse')}
              <KbdGroup>
                <Kbd>{modSymbol}</Kbd>
                <Kbd>B</Kbd>
              </KbdGroup>
            </span>
          }
          ariaLabel={collapsed ? t('pin') : t('collapse')}
          onClick={toggleSidebar}
        >
          <PanelLeft className="cn-rtl-flip" />
        </RailButton>
      </div>
    </nav>
  );
}

/** One page pinned from More: right-click or double-click for Hide tab; Apps and Goals peek the panel on hover. */
function PinnedRailPage({
  projectId,
  id,
  onUnpin,
  hoverShows,
}: {
  projectId: string;
  id: PinnablePage;
  onUnpin: () => void;
  hoverShows: (section: RailPanelPage) => { onPointerEnter: () => void; onPointerLeave: () => void };
}) {
  const tRail = useTranslations('sidebar.iconRail');
  return (
    <PinnedRailItem
      projectId={projectId}
      id={id}
      render={(page, current) => (
        <ContextMenu>
          <ContextMenuTrigger
            asChild
            onDoubleClick={(event) => {
              // A double-click opens the same menu, at the pointer.
              event.currentTarget.dispatchEvent(
                new globalThis.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY }),
              );
            }}
          >
            <span className="flex">
              <RailButton label={page.label} href={page.href} current={current} {...(isRailPanelPage(id) ? hoverShows(id) : {})}>
                {page.icon}
              </RailButton>
            </span>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onClick={onUnpin}>
              <PushPinSlashIcon />
              {tRail('unpinTab')}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    />
  );
}

/**
 * More (⋯), after Review: every page the rail does not show (Search, Spaces,
 * Drive, Apps, Goals, Memory). Drive, Apps and Goals carry a pin that puts the
 * page on the rail. Each row applies its own flag and permission gate.
 */
function RailMoreMenu({
  projectId,
  onOpenSearch,
  pin,
}: {
  projectId: string;
  onOpenSearch?: () => void;
  pin: { pins: readonly PinnablePage[]; toggle: (id: PinnablePage) => void };
}) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const tGroups = useTranslations('sidebar.sessionGroups');
  const [open, setOpen] = useState(false);
  const groupsOn = useFeatureFlag(projectId, 'session_groups').enabled;
  const spacesHref = groupsOn ? (uiRoutes().sessionSpaces?.(projectId) ?? null) : null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint side="right" align="center" alignOffset={0} sideOffset={RAIL_HINT_OFFSET + 2} avoidCollisions={false} label={tRail('more')}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={tRail('more')}
            className={cn(RAIL_CONTROL, 'text-muted-foreground hover:text-foreground', open && 'bg-sidebar-accent text-foreground')}
          >
            <DotsThreeIcon weight="bold" />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent side="right" align="start" className="w-56 p-1" onClick={() => setOpen(false)}>
        <SidebarMenu>
          {onOpenSearch ? (
            <SidebarMenuItem>
              <SidebarMenuButton className="group/menu-button text-sidebar-foreground relative" onClick={onOpenSearch}>
                <span className="shrink-0">
                  <MagnifyingGlassIcon />
                </span>
                <span>{t('search')}</span>
                <KbdGroup className="absolute top-1/2 right-2 -translate-y-1/2">
                  <Kbd>{modSymbol}</Kbd>
                  <Kbd>K</Kbd>
                </KbdGroup>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
          {spacesHref ? (
            <SidebarMenuItem>
              <SidebarMenuButton asChild className="text-sidebar-foreground">
                <Link href={spacesHref} prefetch>
                  <span className="shrink-0">
                    <CirclesThreePlusIcon />
                  </span>
                  <span>{tGroups('heading')}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
          <ProjectNavItems projectId={projectId} review={false} customize={false} omit={['artifacts']} pin={pin} counts={false} />
        </SidebarMenu>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The rail's Review button: a 6px orange corner dot while something waits on
 * the viewer (`useReviewNeedsYouCount`); the count is in its name.
 */
function RailReviewButton({ projectId, href, current }: { projectId: string; href: string; current: boolean }) {
  const t = useTranslations('sidebar');
  const count = useReviewNeedsYouCount(projectId);
  return (
    <RailButton
      label={
        count > 0 ? (
          <span className="flex items-center gap-1.5">
            {t('review')}
            <CountBadge count={count} tone="waiting" />
          </span>
        ) : (
          t('review')
        )
      }
      ariaLabel={t('review')}
      href={href}
      current={current}
    >
      <GitPullRequestIcon />
      {count > 0 ? (
        // A 6px dot on the button's top-right corner, cut out of the rail by a 2px ring
        // in the rail's own background, so it reads on hover and current fills too.
        <span aria-hidden className="bg-kortix-orange ring-background absolute top-1 right-1 size-1.5 rounded-full ring-2" />
      ) : null}
    </RailButton>
  );
}

/**
 * One rail control: an `icon` button, or a link when `href` is set, with its
 * name in a hint on the right. Hover changes color only.
 */
export function RailButton({
  label,
  ariaLabel,
  href,
  current,
  onClick,
  onPointerEnter,
  onPointerLeave,
  className: extraClassName,
  children,
}: {
  label: ReactNode;
  /** Required when `label` is not plain text. */
  ariaLabel?: string;
  href?: string | null;
  current?: boolean;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const name = ariaLabel ?? (typeof label === 'string' ? label : undefined);
  // `relative`: a corner overlay (the Bots needs-you dot) positions against the button.
  const className = cn(
    RAIL_CONTROL,
    'relative text-muted-foreground hover:text-foreground',
    current && 'bg-sidebar-accent text-foreground',
    extraClassName,
  );
  return (
    // Always to the right, centred on the item, at the same distance from the rail as the larger
    // agent tiles (`size-9`, offset 10): never flipped over the item above or below.
    <Hint side="right" align="center" alignOffset={0} sideOffset={RAIL_HINT_OFFSET + 2} avoidCollisions={false} label={label}>
      {href ? (
        <Button asChild variant="ghost" size="icon" className={className}>
          <Link
            href={href}
            prefetch
            aria-label={name}
            aria-current={current ? 'page' : undefined}
            onPointerEnter={onPointerEnter}
            onPointerLeave={onPointerLeave}
          >
            {children}
          </Link>
        </Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={name}
          aria-current={current ? 'page' : undefined}
          onClick={onClick}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          className={className}
        >
          {children}
        </Button>
      )}
    </Hint>
  );
}
