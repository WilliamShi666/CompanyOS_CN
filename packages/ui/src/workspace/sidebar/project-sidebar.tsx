'use client';

import { useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from '../../primitives/sidebar';
import { ProjectPromoCards } from './footer/project-promo-cards';
import { ProjectManifestIssuesAlert } from './footer/project-manifest-issues-alert';
import { ProjectSandboxAlert } from './footer/project-sandbox-alert';
import { ProjectRepositoryDisconnectedAlert } from '../repository-disconnected';
import { NewAgentModalProvider } from './new-agent-modal-provider';
import { ProjectBotNavItems, ProjectNavItems } from './project-nav-items';
import { ProjectBotsNavItem } from './footer/project-bots-nav';
import { botIdForAgentChat, chatSidebarLayout } from '../bots/bot-nav-model';
import { CustomizeSidebarModal } from './customize-sidebar-modal';
import { ProjectSessionList } from './project-session-list';
import { ProjectSpacesNav } from './project-spaces-nav';
import { SIDEBAR_PEEK_CLOSE_DELAY_MS, SIDEBAR_PEEK_OPEN_DELAY_MS } from '../../primitives/sidebar-peek';
import { isRailPanelPage, RailPageActions, RailPagePanel, railPanelPageOf, type RailPanelPage } from './rail-page-panel';
import { SidebarMoreGroup } from './sidebar-more-group';
import { useIsCreatingProjectSession } from '../../internal/hooks/projects/new-session-guard';
import { useNewProjectSession } from '../../internal/hooks/projects/use-new-project-session';
import { useIsMobile } from '../../internal/hooks';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { useFeatureFlag } from '@kortix/sdk/react';
import { useAppsModalStore } from '../../internal/stores/apps-modal-store';
import {
  ArrowUpRightIcon,
  GitPullRequestIcon,
  MagnifyingGlassIcon,
  NavigationArrowIcon,
  PlusIcon,
} from '@phosphor-icons/react';
import { UiLink as Link, useUiPathname, useUiRouter } from '../../providers/ui-provider';
import { useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { SettingsReturnTracker, SidebarDrill } from './sidebar-drill';
import { WorkspaceSettingsRailPublisher, type WorkspaceSettingsRailHost } from '../admin/workspace-settings-rail';
import { ProjectRail } from './project-rail';
import { AgentRail } from './agent-rail/agent-rail';
import { AgentPlacePanel, PlaceTitle, useAgentComposer } from './agent-rail/place-panels';
import { useRailPlace } from './agent-rail/use-rail-place';
import type { RailPlace } from './agent-rail/place';
import { newSessionHref } from '../../lib/routes';
import { isProjectAdminPath } from '../../internal/layout/project-capability-nav';
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

const ComputerConnectModal = lazy(() =>
  import('../../internal/tunnel/computer-connect').then((m) => ({ default: m.ComputerConnectModal })),
);
const ConnectMcpModal = lazy(() =>
  import('../../internal/layout/connect-mcp-modal').then((m) => ({ default: m.ConnectMcpModal })),
);
const AppsModal = lazy(() =>
  import('../../internal/apps-and-extensions/apps-modal').then((m) => ({ default: m.AppsModal })),
);
const SpaceFormModal = lazy(() =>
  import('../session-spaces/space-form-modal').then((m) => ({ default: m.SpaceFormModal })),
);
import { SidebarBalanceWarning } from './footer/project-balance-warning';
import { SidebarUpgradeButton } from './footer/project-upgrade-button';
import { SidebarGlyph as PanelLeft } from '../../icons/sidebar-toggle';
import { Close } from '../../icons/close';
import { DesktopWindowNav } from '../../internal/desktop/desktop-history-controls';
import { useDesktopShell } from '../../internal/layout/sidebar-opener';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const modSymbol = isMac ? '⌘' : 'Ctrl';


/**
 * Workspace pages with a centered bottom composer: home, one session (not the
 * Sessions list), and `/setup`, whose modal opens over home with its banner.
 */
const CENTERED_COMPOSER_ROUTE = /\/workspaces\/[^/]+(?:\/setup|\/sessions\/[^/]+(?:\/.*)?|\/bot(?:\/[^/]+)?)?\/?$/;
/** Workspace pages whose composer runs to the right edge: chat, DMs, channels, Spaces. */
const FULL_COMPOSER_ROUTE = /\/workspaces\/[^/]+\/(?:c|chat|dm|spaces)(?:\/.*)?$/;
/** Workspace settings (`/workspaces/<id>/admin/…`): pages with a Save bar. */
const SETTINGS_ROUTE = /\/workspaces\/[^/]+\/admin(?:\/.*)?$/;

const openAppsModalFromSidebar = () => useAppsModalStore.getState().setOpen(true);

const FloatingPromoCards = memo(function FloatingPromoCards({
  projectId,
  chrome,
  onOpenMcp,
  onOpenComputer,
  onOpenDownloadApp,
}: {
  projectId: string;
  chrome: boolean;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
  onOpenDownloadApp?: () => void;
}) {
  const pathname = useUiPathname();
  if (SETTINGS_ROUTE.test(pathname)) return null;
  return (
    <ProjectPromoCards
      projectId={projectId}
      onOpenMcp={onOpenMcp}
      onOpenComputer={onOpenComputer}
      onOpenChrome={chrome ? openAppsModalFromSidebar : undefined}
      onOpenDownloadApp={onOpenDownloadApp}
      variant="floating"
      composer={
        FULL_COMPOSER_ROUTE.test(pathname)
          ? 'full'
          : CENTERED_COMPOSER_ROUTE.test(pathname)
            ? 'centered'
            : undefined
      }
    />
  );
});

const ProjectSidebarConnectRows = memo(function ProjectSidebarConnectRows({
  projectId,
  accountId,
  isMobile,
  chrome,
  onOpenMcp,
  onOpenComputer,
  onOpenDownloadApp,
}: {
  projectId: string;
  accountId: string | undefined;
  isMobile: boolean;
  chrome: boolean;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
  onOpenDownloadApp?: () => void;
}) {
  return (
    <>
      {/* One card for every promo: MCP, the computer, Chrome, the
          desktop app, the phone app. An empty list collapses. */}
      <li data-row-wrapper className="not-has-[li]:hidden">
        <ul className="pb-1">
          {/* Phone only: on desktop the card floats in the window's
              corner (mounted below, outside the sidebar). */}
          {isMobile ? (
            <ProjectPromoCards
              projectId={projectId}
              onOpenMcp={onOpenMcp}
              onOpenComputer={onOpenComputer}
              onOpenChrome={chrome ? openAppsModalFromSidebar : undefined}
              onOpenDownloadApp={onOpenDownloadApp}
            />
          ) : null}
        </ul>
      </li>
      {/* Last (Jay, 2026-09-03). It is the only paid call to action in
          this group, and above the nav rows it put a sell between the
          user and the links they actually use. */}
      <SidebarUpgradeButton accountId={accountId} />
    </>
  );
});

const ProjectSidebarFooter = memo(function ProjectSidebarFooter({
  projectId,
  accountId,
  chat,
  isMobile,
  chrome,
  onOpenMcp,
  onOpenComputer,
  onOpenDownloadApp,
}: {
  projectId: string;
  accountId: string | undefined;
  chat: boolean;
  isMobile: boolean;
  chrome: boolean;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
  onOpenDownloadApp?: () => void;
}) {
  return (
    /* No vertical padding until a real row renders (the connect rows' wrapper does not count):
       with every row empty, the padding alone left a 15px strip. */
    <SidebarGroup className="mt-auto py-0 has-[li:not([data-row-wrapper])]:py-2">
      <SidebarMenu className="gap-1">
        {/* Status only, then the two connect rows (Jay, 2026-10-12).
            Navigation lives in the top group. The ChatGPT connect row
            left the sidebar: it stays in Settings → Connected. */}
        <ProjectRepositoryDisconnectedAlert projectId={projectId} />
        <ProjectSandboxAlert projectId={projectId} />
        <ProjectManifestIssuesAlert projectId={projectId} />
        <SidebarBalanceWarning accountId={accountId} />
        {chat ? null : (
          <ProjectSidebarConnectRows
            projectId={projectId}
            accountId={accountId}
            isMobile={isMobile}
            chrome={chrome}
            onOpenMcp={onOpenMcp}
            onOpenComputer={onOpenComputer}
            onOpenDownloadApp={onOpenDownloadApp}
          />
        )}
      </SidebarMenu>
    </SidebarGroup>
  );
});

interface ProjectSidebarShellProps {
  projectId: string;
  menu?: ReactNode;
  help?: ReactNode;
  onOpenSearch?: () => void;
  onOpenDownloadApp?: () => void;
  chrome: boolean;
  accountId: string | undefined;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
}

export function ProjectSidebar({
  projectId,
  menu,
  help,
  onOpenSearch,
  onOpenDownloadApp,
  settingsHost,
}: {
  projectId: string;
  /**
   * Which host pages Workspace settings lists (apps/web: the account panes).
   * With the icon rail, the sidebar computes the Customize list itself from
   * it, so hovering Customize on any page shows real rows.
   */
  settingsHost?: WorkspaceSettingsRailHost;
  /**
   * The footer's help control (apps/web passes `HelpMenu`: docs, support,
   * shortcuts, status, what's new). Without it, the sidebar has no footer.
   */
  help?: ReactNode;
  /**
   * Opens the host's download surface (the Kortix web app: Apps and
   * extensions). Without it, the promo cards have no desktop or phone app slide.
   */
  onOpenDownloadApp?: () => void;
  /**
   * Opens the host's search (apps/web: its command palette). Without it, the
   * header has no Search button.
   */
  onOpenSearch?: () => void;
  /**
   * The header's first control: who is signed in, the workspace, account
   * actions (apps/web passes `WorkspaceSwitcher`). Without it, the header
   * shows only the sidebar's own buttons.
   */
  menu?: ReactNode;
}) {
  const isMobile = useIsMobile();
  const railFlag = useFeatureFlag(projectId, 'sidebar_rail').enabled;
  const agentRailFlag = useFeatureFlag(projectId, 'agent_rail').enabled;
  const agentRail = !isMobile && agentRailFlag;
  const railed = !isMobile && (railFlag || agentRail);
  const accountId = useBillingAccountId();
  const chrome = useFeatureFlag(projectId, 'chrome').enabled;

  // Mounted outside <Sidebar>: the mobile sheet unmounts its content on close.
  const [computerConnectOpen, setComputerConnectOpen] = useState(false);
  const [connectMcpOpen, setConnectMcpOpen] = useState(false);
  const computerConnectMounted = useMountAfterOpen(computerConnectOpen);
  const connectMcpMounted = useMountAfterOpen(connectMcpOpen);
  const openComputerConnect = useCallback(() => setComputerConnectOpen(true), []);
  const openConnectMcp = useCallback(() => setConnectMcpOpen(true), []);

  return (
    // The New agent modal mounts beside <Sidebar>, outside the mobile sheet.
    <NewAgentModalProvider projectId={projectId}>
      {/* The sidebar fills the Customize list itself, on every page and in every
          sidebar mode, so opening Customize draws its rows at once instead of a
          skeleton that only the settings page could end. */}
      {settingsHost ? <WorkspaceSettingsRailPublisher projectId={projectId} host={settingsHost} /> : null}
      <CustomizeSidebarModal projectId={projectId} />
      {railed ? (
        <RailedProjectSidebar
          projectId={projectId}
          agentRail={agentRail}
          menu={menu}
          help={help}
          onOpenSearch={onOpenSearch}
          onOpenDownloadApp={onOpenDownloadApp}
          chrome={chrome}
          accountId={accountId}
          onOpenMcp={openConnectMcp}
          onOpenComputer={openComputerConnect}
        />
      ) : (
        <StandardProjectSidebar
          projectId={projectId}
          menu={menu}
          help={help}
          onOpenSearch={onOpenSearch}
          onOpenDownloadApp={onOpenDownloadApp}
          chrome={chrome}
          accountId={accountId}
          onOpenMcp={openConnectMcp}
          onOpenComputer={openComputerConnect}
        />
      )}
      <SettingsReturnTracker projectId={projectId} />
      {/* Desktop: the promo card floats in the window's bottom-right corner,
          outside the sidebar and its More disclosure, so it shows whether or
          not the sidebar or More is open. Settings pages leave it out: their
          Save bar docks at the same bottom edge. */}
      {isMobile ? null : (
        <FloatingPromoCards
          projectId={projectId}
          chrome={chrome}
          onOpenMcp={openConnectMcp}
          onOpenComputer={openComputerConnect}
          onOpenDownloadApp={onOpenDownloadApp}
        />
      )}
      {computerConnectMounted ? (
        <Suspense fallback={null}>
          <ComputerConnectModal
            projectId={projectId}
            open={computerConnectOpen}
            onOpenChange={setComputerConnectOpen}
          />
        </Suspense>
      ) : null}
      <LazyAppsModalHost
        chrome={chrome}
        onOpenComputer={openComputerConnect}
        onOpenMcp={openConnectMcp}
      />
      {connectMcpMounted ? (
        <Suspense fallback={null}>
          <ConnectMcpModal open={connectMcpOpen} onOpenChange={setConnectMcpOpen} />
        </Suspense>
      ) : null}
    </NewAgentModalProvider>
  );
}

/** Standard sidebar (no icon rail / agent rail): holds zero route hooks so route switches do not re-render the sidebar shell. */
function StandardProjectSidebar({
  projectId,
  menu,
  help,
  onOpenSearch,
  onOpenDownloadApp,
  chrome,
  accountId,
  onOpenMcp,
  onOpenComputer,
}: ProjectSidebarShellProps) {
  const t = useTranslations('sidebar');
  const tCommon = useTranslations('common');
  const { state, setOpenMobile, toggleSidebar, peek } = useSidebar();
  const isExpanded = state === 'expanded';
  const isMobile = useIsMobile();
  const desktopShell = useDesktopShell();
  const desktopToolbar = !!desktopShell;
  const sessionsGroupRef = useRef<HTMLDivElement>(null);

  const kortixBotFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const kortixBot = kortixBotFlag.enabled === true;
  const chat = chatSidebarLayout({ chat: useFeatureFlag(projectId, 'chat').enabled === true, kortixBot });

  const handleDrilledNavigate = useCallback(() => {
    if (isMobile) setOpenMobile(false);
  }, [isMobile, setOpenMobile]);

  const newSession = useNewProjectSession(projectId);
  const creatingSession = useIsCreatingProjectSession(projectId);
  const handleNewSession = useCallback(() => {
    newSession();
    if (isMobile) setOpenMobile(false);
  }, [newSession, isMobile, setOpenMobile]);
  const handleNewSessionClick = useCallback(() => {
    if (isMobile) setOpenMobile(false);
  }, [isMobile, setOpenMobile]);

  const handleOpenSearch = useCallback(() => {
    if (isMobile) setOpenMobile(false);
    onOpenSearch?.();
  }, [isMobile, setOpenMobile, onOpenSearch]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === 'j' || event.key === 'J')
      ) {
        event.preventDefault();
        handleNewSession();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleNewSession]);

  const newSessionRowBody = (
    <>
      <span className="shrink-0">
        {creatingSession ? <Loading className="size-4" /> : <NavigationArrowIcon className="rotate-90" />}
      </span>
      <span>{t('newSession')}</span>
      {!isMobile && (
        <KbdGroup className="absolute top-1/2 right-2 -translate-y-1/2 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100">
          <Kbd>{modSymbol}</Kbd>
          <Kbd>J</Kbd>
        </KbdGroup>
      )}
    </>
  );

  return (
    <Sidebar
      collapsible="offcanvas"
      variant="inset"
      className="[scrollbar-width:'none'] [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden"
    >
      <SidebarHeader
        className={cn('kx-project-sidebar-header space-y-2 pr-3', desktopToolbar && !isMobile && 'pb-0')}
        data-peek={peek ? '' : undefined}
      >
        {desktopToolbar && !isMobile ? (
          peek ? null : (
            <div className="kx-titlebar-row kx-titlebar-band-height kx-project-sidebar-titlebar kx-project-sidebar-toolbar -mr-2.5 flex w-[calc(100%+0.625rem)] items-center justify-end">
              <DesktopWindowNav
                toggleLabel={t('collapse')}
                toggleHint={
                  <span className="flex items-center gap-1.5">
                    {t('collapse')}
                    <KbdGroup>
                      <Kbd>{modSymbol}</Kbd>
                      <Kbd>B</Kbd>
                    </KbdGroup>
                  </span>
                }
                onToggle={toggleSidebar}
              />
            </div>
          )
        ) : (
          <div
            className={cn(
              'flex w-full items-center gap-1',
              !peek && 'kx-titlebar-row kx-titlebar-band-height kx-project-sidebar-titlebar',
            )}
          >
            {menu ? <div className="min-w-0">{menu}</div> : null}
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              {onOpenSearch && (
                <Hint
                  side="bottom"
                  label={
                    <span className="flex items-center gap-1.5">
                      {t('search')}
                      {!isMobile && (
                        <KbdGroup>
                          <Kbd>{modSymbol}</Kbd>
                          <Kbd>K</Kbd>
                        </KbdGroup>
                      )}
                    </span>
                  }
                >
                  <Button
                    type="button"
                    aria-label={t('search')}
                    variant="ghost"
                    size="icon"
                    onClick={handleOpenSearch}
                    className="shrink-0 hit-area-y-3"
                  >
                    <MagnifyingGlassIcon className="size-4" />
                  </Button>
                </Hint>
              )}
              {isMobile && (
                <Button
                  type="button"
                  aria-label={tCommon('close')}
                  variant="ghost"
                  size="icon"
                  onClick={() => setOpenMobile(false)}
                  className="shrink-0 hit-area-y-3"
                >
                  <Close />
                </Button>
              )}
              {!isMobile && !peek && (
                <Hint
                  side="bottom"
                  label={
                    <span className="flex items-center gap-1.5">
                      {isExpanded ? t('collapse') : t('pin')}
                      <KbdGroup>
                        <Kbd>{modSymbol}</Kbd>
                        <Kbd>B</Kbd>
                      </KbdGroup>
                    </span>
                  }
                >
                  <Button
                    type="button"
                    aria-label={isExpanded ? t('collapse') : t('pin')}
                    variant="ghost"
                    size="icon"
                    onClick={toggleSidebar}
                    className="shrink-0"
                  >
                    <PanelLeft className="cn-rtl-flip" />
                  </Button>
                </Hint>
              )}
            </div>
          </div>
        )}
      </SidebarHeader>
      <SidebarContent className="relative min-h-0 flex-1 [scrollbar-width:'none'] overflow-hidden [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden [&_[data-sidebar=menu-button]]:pl-2 [&_[data-sidebar=menu-button]]:pr-2">
        <SidebarDrill projectId={projectId} onNavigate={handleDrilledNavigate}>
          <SidebarGroup className="py-0">
            <SidebarMenu>
              {chat ? null : (
                <SidebarMenuItem>
                  {creatingSession ? (
                    <SidebarMenuButton
                      disabled
                      aria-busy
                      className="group/menu-button text-sidebar-foreground relative"
                    >
                      {newSessionRowBody}
                    </SidebarMenuButton>
                  ) : (
                    <SidebarMenuButton
                      asChild
                      className="group/menu-button text-sidebar-foreground relative"
                    >
                      {/* The bare workspace URL opens Review: New session names the composer. */}
                      <Link href={newSessionHref(projectId)} prefetch onClick={handleNewSessionClick}>
                        {newSessionRowBody}
                      </Link>
                    </SidebarMenuButton>
                  )}
                </SidebarMenuItem>
              )}

              {chat || kortixBotFlag.isLoading ? null : kortixBot ? (
                <ProjectBotNavItems projectId={projectId} />
              ) : (
                <ProjectNavItems projectId={projectId} />
              )}
            </SidebarMenu>
          </SidebarGroup>

          {kortixBot ? (
            // Many Agents scroll in their own block: the session list below keeps at least 40% of the column.
            <SidebarGroup className="max-h-3/5 shrink-0 overflow-y-auto py-0 pt-0.5 [scrollbar-width:none]">
              <SidebarMenu className="gap-0.5">
                <ProjectBotsNavItem projectId={projectId} />
              </SidebarMenu>
            </SidebarGroup>
          ) : null}

          <SidebarGroup className="min-h-0 flex-1 flex-col py-0" ref={sessionsGroupRef}>
            {chat ? (
              <>
                <div className="min-h-0 flex-1">
                  <ProjectSpacesNav projectId={projectId} review />
                </div>
                <SidebarMoreGroup
                  projectId={projectId}
                  footer={
                    <SidebarMenu className="gap-1">
                      <ProjectSidebarConnectRows
                        projectId={projectId}
                        accountId={accountId}
                        isMobile={isMobile}
                        chrome={chrome}
                        onOpenMcp={onOpenMcp}
                        onOpenComputer={onOpenComputer}
                        onOpenDownloadApp={onOpenDownloadApp}
                      />
                    </SidebarMenu>
                  }
                />
              </>
            ) : kortixBotFlag.isLoading ? null : (
              // Always the last block: with `kortix_v2_ux` on it follows the Agents.
              <ProjectSessionList projectId={projectId} />
            )}
          </SidebarGroup>

          <ProjectSidebarFooter
            projectId={projectId}
            accountId={accountId}
            chat={chat}
            isMobile={isMobile}
            chrome={chrome}
            onOpenMcp={onOpenMcp}
            onOpenComputer={onOpenComputer}
            onOpenDownloadApp={onOpenDownloadApp}
          />
        </SidebarDrill>
      </SidebarContent>

      {desktopToolbar && !isMobile && (menu || help) ? (
        <SidebarFooter className="flex-row items-center gap-1 pt-0">
          {menu ? <div className="min-w-0">{menu}</div> : null}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {onOpenSearch ? (
              <Hint
                side="top"
                label={
                  <span className="flex items-center gap-1.5">
                    {t('search')}
                    <KbdGroup>
                      <Kbd>{modSymbol}</Kbd>
                      <Kbd>K</Kbd>
                    </KbdGroup>
                  </span>
                }
              >
                <Button
                  type="button"
                  aria-label={t('search')}
                  variant="ghost"
                  size="icon"
                  onClick={handleOpenSearch}
                  className="text-muted-foreground hover:text-foreground shrink-0"
                >
                  <MagnifyingGlassIcon className="size-4" />
                </Button>
              </Hint>
            ) : null}
            {help}
          </div>
        </SidebarFooter>
      ) : help ? (
        <SidebarFooter className="flex-row pt-0 pl-2.5">{help}</SidebarFooter>
      ) : null}

      <SidebarRail aria-label={t('resize')} title={t('resizeHelp')} />
    </Sidebar>
  );
}

/** Railed sidebar (`sidebar_rail` or `agent_rail`, desktop only): route hooks live here so the default sidebar skips them. */
function RailedProjectSidebar({
  projectId,
  agentRail,
  menu,
  help,
  onOpenSearch,
  onOpenDownloadApp,
  chrome,
  accountId,
  onOpenMcp,
  onOpenComputer,
}: ProjectSidebarShellProps & { agentRail: boolean }) {
  const t = useTranslations('sidebar');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tArtifacts = useTranslations('artifacts');
  const { state, peek } = useSidebar();
  const isExpanded = state === 'expanded';
  const pathname = useUiPathname();
  const sessionsGroupRef = useRef<HTMLDivElement>(null);
  const railPlace = useRailPlace(projectId);
  const [peekPlace, setPeekPlace] = useState<RailPlace | null>(null);
  const settingsOpen = isProjectAdminPath(pathname);
  const [peekSection, setPeekSection] = useState<'home' | 'spaces' | 'customize' | RailPanelPage>('home');
  const preview = useRailPreview(isExpanded);
  const peeking = isExpanded ? preview.on : peek;
  const peekOverride = peeking ? peekSection === 'customize' : undefined;
  const showingSettings = peekOverride ?? settingsOpen;
  const groupsOn = useFeatureFlag(projectId, 'session_groups').enabled;
  const spacesHref = groupsOn ? (uiRoutes().sessionSpaces?.(projectId) ?? null) : null;
  const spacesOpen = !!spacesHref && !!pathname && (pathname === spacesHref || pathname.startsWith(`${spacesHref}/`));
  const showingSpaces = !showingSettings && (peeking ? peekSection === 'spaces' : spacesOpen);
  const showingPage: RailPanelPage | null =
    !showingSettings && !showingSpaces
      ? peeking
        ? isRailPanelPage(peekSection) ? peekSection : null
        : railPanelPageOf(projectId, pathname)
      : null;
  const pageLabel =
    showingPage === 'bots'
      ? t('iconRail.bot')
      : showingPage === 'apps'
        ? tI18nComplete.raw('text89dd748442c1')
        : showingPage === 'artifacts'
          ? tArtifacts('title')
        : showingPage === 'goals'
          ? t('goals')
          : '';
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const newSpaceMounted = useMountAfterOpen(newSpaceOpen);
  const [chatTab, setChatTab] = useState<'chat' | 'sessions'>('chat');
  const reviewAccess = useCapabilityAccess(projectId);
  const reviewPage = reviewHref(projectId);
  const reviewLink =
    reviewPage && reviewAccess.settled && reviewAccess.tabs.includes('review')
      ? { href: reviewPage, active: !!pathname?.startsWith(reviewPage.split('?')[0]!) }
      : null;
  const [sessionsFilterSlot, setSessionsFilterSlot] = useState<HTMLDivElement | null>(null);
  const router = useUiRouter();
  const openAgentComposer = useAgentComposer(projectId);
  const shownPlace = agentRail && peek && !isExpanded && peekPlace ? peekPlace : railPlace.place;
  const { choose: choosePlace } = railPlace;
  const kortixBotFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const kortixBot = kortixBotFlag.enabled === true;
  const chat = chatSidebarLayout({ chat: useFeatureFlag(projectId, 'chat').enabled === true, kortixBot });
  const newSessionWith = useCallback(
    (name: string) => {
      openAgentComposer(name);
      router.push(newSessionHref(projectId));
    },
    [openAgentComposer, router, projectId],
  );
  const pickPlace = useCallback(
    (next: RailPlace) => {
      choosePlace(next);
      setPeekPlace(null);
      if (next.kind !== 'agent') return;
      const botHref = kortixBot ? uiRoutes().bots?.(projectId, botIdForAgentChat(next.name) ?? next.name) : null;
      if (botHref) router.push(botHref);
      else newSessionWith(next.name);
    },
    [choosePlace, kortixBot, router, projectId, newSessionWith],
  );
  const onHome = !!pathname && pathname.replace(/\/$/, '').endsWith(`/workspaces/${projectId}`);
  const homeAgent = agentRail && onHome && railPlace.place.kind === 'agent' ? railPlace.place.name : null;
  useEffect(() => {
    if (homeAgent) openAgentComposer(homeAgent);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per agent shown on the home, not per render
  }, [homeAgent]);
  const tGroups = useTranslations('sidebar.sessionGroups');
  const handleDrilledNavigate = useCallback(() => {}, []);

  const newSession = useNewProjectSession(projectId);
  const creatingSession = useIsCreatingProjectSession(projectId);
  const handleNewSession = useCallback(() => {
    newSession();
  }, [newSession]);
  const handleOpenSearch = useCallback(() => {
    onOpenSearch?.();
  }, [onOpenSearch]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === 'j' || event.key === 'J')
      ) {
        event.preventDefault();
        handleNewSession();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleNewSession]);

  const newSessionRowBody = (
    <>
      <span className="shrink-0">
        {creatingSession ? <Loading className="size-4" /> : <NavigationArrowIcon className="rotate-90" />}
      </span>
      <span>{t('newSession')}</span>
      <KbdGroup className="absolute top-1/2 right-2 -translate-y-1/2 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100">
        <Kbd>{modSymbol}</Kbd>
        <Kbd>J</Kbd>
      </KbdGroup>
    </>
  );

  return (
    <>
      <Sidebar
        collapsible="offcanvas"
        variant="inset"
        rail={
          agentRail ? (
            <AgentRail
              projectId={projectId}
              place={railPlace.place}
              onPick={pickPlace}
              onNewSession={kortixBot ? newSessionWith : undefined}
              onPeek={setPeekPlace}
              onOpenSearch={onOpenSearch ? handleOpenSearch : undefined}
              help={help}
              workspace={menu}
            />
          ) : (
            <ProjectRail
              projectId={projectId}
              onOpenSearch={onOpenSearch ? handleOpenSearch : undefined}
              help={help}
              settingsOpen={settingsOpen}
              onPeek={setPeekSection}
              onPreviewEnter={preview.enter}
              onPreviewLeave={preview.leave}
            />
          )
        }
        className="[scrollbar-width:'none'] [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden"
        {...(isExpanded ? { onPointerEnter: preview.keep, onPointerLeave: preview.leave } : {})}
      >
        <SidebarHeader className="kx-project-sidebar-header space-y-2 pr-3" data-peek={peek ? '' : undefined}>
          <div
            className={cn(
              'flex w-full items-center gap-1 px-2',
              !peek && 'kx-titlebar-row kx-titlebar-band-height kx-project-sidebar-titlebar',
            )}
          >
            {agentRail ? (
              <>
                <PlaceTitle projectId={projectId} place={shownPlace} />
                {shownPlace.kind === 'agent' ? (
                  <div ref={setSessionsFilterSlot} className="-mr-1.75 flex shrink-0 items-center" />
                ) : null}
              </>
            ) : chat && !showingSettings && !showingSpaces && !showingPage ? (
              <Tabs value={chatTab} onValueChange={(value) => setChatTab(value as 'chat' | 'sessions')} className="min-w-0 flex-1">
                <TabsList variant="secondary" size="sm" className="-ml-2.5">
                  <TabsTrigger value="chat" className="w-fit flex-none px-2.5">
                    {t('spaces.chat')}
                  </TabsTrigger>
                  <TabsTrigger value="sessions" className="w-fit flex-none px-2.5">
                    {t('sessions')}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            ) : (
              <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
                {/* Customize: no title, its search field leads the panel. */}
                {showingSettings ? null : showingSpaces ? tGroups('heading') : showingPage ? pageLabel : t('sessions')}
              </span>
            )}
            {agentRail || showingSettings ? null : showingPage ? (
              <RailPageActions projectId={projectId} page={showingPage} label={pageLabel} />
            ) : showingSpaces ? (
              <div className="-mr-1.75 flex shrink-0 items-center gap-0.5">
                {spacesHref ? (
                  <Hint label={tGroups('allSpaces')} side="bottom">
                    <Button asChild variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground">
                      <Link href={spacesHref} prefetch aria-label={tGroups('allSpaces')}>
                        <ArrowUpRightIcon className="cn-rtl-flip size-4" />
                      </Link>
                    </Button>
                  </Hint>
                ) : null}
                <Hint label={tGroups('newGroup')} side="bottom">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={tGroups('newGroup')}
                    onClick={() => setNewSpaceOpen(true)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <PlusIcon className="size-4" />
                  </Button>
                </Hint>
              </div>
            ) : chat && chatTab === 'chat' ? (
              reviewLink ? (
                <Hint label={t('spaces.review')} side="bottom">
                  <Button
                    asChild
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'text-muted-foreground hover:text-foreground -mr-1.75',
                      reviewLink.active && 'bg-sidebar-accent text-foreground',
                    )}
                  >
                    <Link
                      href={reviewLink.href}
                      prefetch
                      aria-label={t('spaces.review')}
                      aria-current={reviewLink.active ? 'page' : undefined}
                    >
                      <GitPullRequestIcon className="size-4" />
                    </Link>
                  </Button>
                </Hint>
              ) : null
            ) : (
              <div ref={setSessionsFilterSlot} className="-mr-1.75 flex shrink-0 items-center" />
            )}
          </div>
        </SidebarHeader>
        <SidebarContent className="relative min-h-0 flex-1 [scrollbar-width:'none'] overflow-hidden [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden [&_[data-sidebar=menu-button]]:pl-2 [&_[data-sidebar=menu-button]]:pr-2">
          <SidebarDrill
            projectId={projectId}
            onNavigate={handleDrilledNavigate}
            hideBack
            drilledOverride={agentRail ? shownPlace.kind === 'project' : peekOverride}
            instant
          >
            {agentRail ? (
              shownPlace.kind === 'agent' ? (
                <AgentPlacePanel
                  projectId={projectId}
                  agentName={shownPlace.name}
                  filterSlot={sessionsFilterSlot}
                  onNavigate={handleDrilledNavigate}
                />
              ) : null
            ) : (
              <>
                <SidebarGroup className="py-0">
                  <SidebarMenu>
                    {chat || showingSpaces || showingPage ? null : (
                      <SidebarMenuItem>
                        {creatingSession ? (
                          <SidebarMenuButton
                            disabled
                            aria-busy
                            className="group/menu-button text-sidebar-foreground relative"
                          >
                            {newSessionRowBody}
                          </SidebarMenuButton>
                        ) : (
                          <SidebarMenuButton
                            asChild
                            className="group/menu-button text-sidebar-foreground relative"
                          >
                            <Link href={newSessionHref(projectId)} prefetch>
                              {newSessionRowBody}
                            </Link>
                          </SidebarMenuButton>
                        )}
                      </SidebarMenuItem>
                    )}
                  </SidebarMenu>
                </SidebarGroup>

                <SidebarGroup className="min-h-0 flex-1 flex-col py-0" ref={sessionsGroupRef}>
                  {showingPage ? (
                    <RailPagePanel projectId={projectId} page={showingPage} />
                  ) : chat ? (
                    chatTab === 'sessions' ? (
                      <ProjectSessionList projectId={projectId} hideSpaces filterSlot={sessionsFilterSlot} />
                    ) : (
                      <div className="min-h-0 flex-1">
                        <ProjectSpacesNav projectId={projectId} review={false} />
                      </div>
                    )
                  ) : (
                    <ProjectSessionList
                      projectId={projectId}
                      hideSpaces={!showingSpaces}
                      spacesOnly={showingSpaces}
                      filterSlot={sessionsFilterSlot}
                    />
                  )}
                </SidebarGroup>
              </>
            )}

            <ProjectSidebarFooter
              projectId={projectId}
              accountId={accountId}
              chat={chat}
              isMobile={false}
              chrome={chrome}
              onOpenMcp={onOpenMcp}
              onOpenComputer={onOpenComputer}
              onOpenDownloadApp={onOpenDownloadApp}
            />
          </SidebarDrill>
        </SidebarContent>

        {menu && !agentRail ? <SidebarFooter className="pt-0">{menu}</SidebarFooter> : null}

        <SidebarRail aria-label={t('resize')} title={t('resizeHelp')} />
      </Sidebar>
      {newSpaceMounted ? (
        <Suspense fallback={null}>
          <SpaceFormModal
            projectId={projectId}
            space={null}
            open={newSpaceOpen}
            onOpenChange={setNewSpaceOpen}
            onSaved={(space) => {
              const href = uiRoutes().sessionSpace?.(projectId, space.group_id);
              if (href) router.push(href);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function LazyAppsModalHost({
  chrome,
  onOpenComputer,
  onOpenMcp,
}: {
  chrome: boolean;
  onOpenComputer: () => void;
  onOpenMcp: () => void;
}) {
  const open = useAppsModalStore((s) => s.open);
  const [everOpened, setEverOpened] = useState(open);
  if (open && !everOpened) setEverOpened(true);
  if (!everOpened) return null;
  return (
    <Suspense fallback={null}>
      <AppsModal
        chrome={chrome}
        onOpenComputer={onOpenComputer}
        onOpenMcp={onOpenMcp}
      />
    </Suspense>
  );
}

/**
 * Docked open, with the rail: a hover on a rail item shows that item's list in
 * the panel. The same hover intent as the collapsed peek: 100 ms to show, so
 * a pointer crossing the rail does not flash lists, and 250 ms to go back to
 * the route's list after the pointer leaves the rail and the panel. While a
 * menu opened from the list is up (it portals outside the panel), the list
 * stays, so the menu's row does not unmount under the pointer.
 */
function useRailPreview(active: boolean) {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  useEffect(() => {
    if (active) return;
    clear();
    setOn(false);
  }, [active, clear]);

  const enter = useCallback(() => {
    clear();
    if (on) return;
    timer.current = setTimeout(() => setOn(true), SIDEBAR_PEEK_OPEN_DELAY_MS);
  }, [clear, on]);
  const leave = useCallback(() => {
    clear();
    const end = () => {
      timer.current = null;
      if (document.querySelector('[role="menu"]')) {
        timer.current = setTimeout(end, SIDEBAR_PEEK_CLOSE_DELAY_MS);
        return;
      }
      setOn(false);
    };
    timer.current = setTimeout(end, SIDEBAR_PEEK_CLOSE_DELAY_MS);
  }, [clear]);
  // Entering the panel keeps a preview that is up; it never starts one.
  const keep = useCallback(() => {
    if (on) clear();
  }, [clear, on]);

  return { on: active && on, enter, leave, keep };
}
