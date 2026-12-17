'use client';

import { ApiError, type Bot, type BotChat as BotChatState } from '@kortix/sdk';
import { qk, useBot, useBotChat, useBotRuns, useFeatureFlag, useSession } from '@kortix/sdk/react';
import { CaretLeftIcon, CaretRightIcon, GearSixIcon, ListChecksIcon } from '@phosphor-icons/react';
import { SidebarGlyph } from '../../icons/sidebar-toggle';
import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';

import { useTranslations } from '../../i18n';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { ProjectScope } from '../../internal/project-scope';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { uiRoutes } from '../../lib/routes';
import { closeChatSidePanel } from '../../internal/stores/chat-side-panel-store';
import { cn } from '../../lib/utils';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiSearchParams, useUiShallowNavigate } from '../../providers/ui-provider';
import { SessionPanelProvider, useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { useSessionPanelSessionSync } from '../../session/panel/use-session-panel-state';
import { BotAddMenu, BotTabs } from './bot-add-menu';
import { BotChatSkeleton } from './bot-chat-skeleton';
import { BotConversation } from './bot-conversation';
import { BotThreadedChat } from './bot-threaded-chat';
import type { BotPanelTab } from './bot-panel';
import type { AgentEditorRow } from '../../customize/agents/agent-editor-dialog';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { BotStatusDot } from './bot-status';
import { useChatSidePanel, usePanelFullScreen } from './use-chat-side-panel';
import { MOD_KEY } from './tasks/task-model';

const AgentEditorDialog = lazy(() =>
  import('../../customize/agents/agent-editor-dialog').then((m) => ({ default: m.AgentEditorDialog })),
);
const BotPanel = lazy(() =>
  import('./bot-panel').then((m) => ({ default: m.BotPanel })),
);
const ChatSidePanel = lazy(() => import('./chat-side-panel').then((m) => ({ default: m.ChatSidePanel })));
const SessionDetailPanel = lazy(() =>
  import('../../session/panel/session-detail-panel').then((m) => ({ default: m.SessionDetailPanel })),
);

const BOT_PANEL_TABS: ReadonlySet<BotPanelTab> = new Set(['tasks', 'folder']);

/** The panel tab ⌘I and the panel button open on, per browser. */
const PANEL_TAB_KEY = 'kortix:bot-panel-tab';

/**
 * One Bot (`botId` is the agent's slug): the viewer's own one-to-one chat
 * with it (a DM), one right panel that shows either the Bot's details (Tasks,
 * Folder) or a file the chat opened, and the agent editor dialog the gear opens.
 * `?pane=tasks[&task=<task_id>]` opens the panel on Tasks (a task card's
 * header in the chat links there). The panel starts closed: the chat is the page. Below `xl` the open
 * panel takes the whole column; its close button brings the chat back.
 */
export function BotView({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage');
  const bot = useBot(projectId, botId);
  // The chat's POST runs beside the Bot's read, not after it: this is its one call site.
  const chat = useBotChat(projectId, botId);
  // The panel and the settings dialog live here, so they survive every loading stage below.
  const layout = useBotLayoutState(botId);

  if (bot.isLoading) return <BotLoadingShell />;
  const gone = bot.error instanceof ApiError && (bot.error.status === 404 || bot.error.status === 403);
  // A failed background poll keeps the open chat: only a refusal, or no Bot read yet, closes it.
  const kept = !!bot.data && !bot.isPlaceholderData && !gone;
  if ((bot.isError && !kept) || !bot.data) {
    const botsHref = uiRoutes().bots?.(projectId);
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={gone ? t('notFoundTitle') : t('botLoadFailed')}
        description={gone ? t('notFoundDescription') : t('botLoadFailedDescription')}
        action={
          gone ? (
            botsHref ? (
              <Button asChild variant="outline">
                <Link href={botsHref}>{t('backToBots')}</Link>
              </Button>
            ) : null
          ) : (
            <Button variant="outline" onClick={() => void bot.refetch()}>
              {t('tryAgain')}
            </Button>
          )
        }
      />
    );
  }
  return <BotChat projectId={projectId} bot={bot.data} chat={chat} layout={layout} />;
}

/** The Bot header's row: the session bar's height on the desktop title bar's row, without the bar's rule. */
const BOT_BAR = 'kx-titlebar-row kx-capability-titlebar flex h-11 shrink-0 items-center';

/**
 * A Bot page before its Bot loads: an empty bar of the header's height, then
 * the chat's skeleton, on the lines every later loading stage draws it.
 */
export function BotLoadingShell() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn(BOT_BAR, 'px-2')} />
      <ChatLoading />
    </div>
  );
}

/** The right panel while its code loads: it holds a file, an artifact or a list, so the chat's skeleton does not fit it. */
function PanelLoading() {
  return (
    <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
      <Loading className="size-5" />
    </div>
  );
}

/** Every loading stage of a Bot draws this one skeleton, in the chat column, so nothing jumps between stages. */
function ChatLoading() {
  return <BotChatSkeleton />;
}

/**
 * The viewer's chat with the Bot, theirs alone: `useBotChat` gets or creates
 * it on mount. Until it answers, the layout draws the chat's loading or error
 * state; the details panel works either way. A replaced session (a new
 * `generation`) has a new id, so everything under it remounts on it; the
 * older sessions read on above it as one history.
 *
 * A cached chat paints at once, but sends only once this mount's read has
 * confirmed its session: a settings save can replace it. A refusal (403, 404)
 * or a failed read wins over the cached chat.
 */
function BotChat({
  projectId,
  bot,
  chat,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: ReturnType<typeof useBotChat>;
  layout: BotLayoutState;
}) {
  const t = useTranslations('botPage');
  const status = chat.error instanceof ApiError ? chat.error.status : null;
  const failed = chat.isError && !chat.isFetching;
  if (chat.data && !failed) {
    const confirmed = chat.isFetchedAfterMount && !chat.isFetching;
    // A chat with threads (`workers`) is its stored messages: no session is mounted for it.
    if (chat.data.workers)
      return (
        <BotThreadedChat
          projectId={projectId}
          bot={bot}
          chat={chat.data}
          // A latch: the chat polls while a thread works, and a refetch must not disable the composers. No session to replace here.
          confirmed={chat.isFetchedAfterMount}
          refetchChat={chat.refetch}
          linkedThreadId={layout.linkedThreadId}
          onThreadShown={layout.dropThreadLink}
          layout={(main) => (
            <BotLayout
              projectId={projectId}
              bot={bot}
              layout={layout}
              threadsWorking={(chat.data?.workers ?? []).filter((worker) => worker.status === 'running').length}
            >
              {main}
            </BotLayout>
          )}
        />
      );
    return <BotChatSession key={chat.data.session_id} projectId={projectId} bot={bot} chat={chat.data} confirmed={confirmed} layout={layout} />;
  }

  let body: ReactNode;
  if (!failed) {
    body = <ChatLoading />;
  } else if (status === 403 || status === 404) {
    // Final: the viewer may not use this Bot (`bot_forbidden`) or it is gone. A retry cannot change it.
    const botsHref = uiRoutes().bots?.(projectId);
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={status === 403 ? t('chat.noAccessLine') : t('notFoundTitle')}
        description={status === 403 ? undefined : t('notFoundDescription')}
        action={
          botsHref ? (
            <Button asChild variant="outline">
              <Link href={botsHref}>{t('backToBots')}</Link>
            </Button>
          ) : null
        }
      />
    );
  } else {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('chat.openFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" onClick={() => void chat.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }
  return (
    <BotLayout projectId={projectId} bot={bot} layout={layout}>
      {body}
    </BotLayout>
  );
}

/**
 * The chat's session, and the session page's file panel around the chat and
 * the right panel (`SessionPanelProvider`, as `SessionWorkspace` mounts it).
 * With the provider mounted and the runtime up, every file intent in the chat
 * (a card's Open, a clickable path) opens in the right panel, not in the
 * preview dialog. Before the runtime is up the provider runs on the Kortix
 * session id as a boot shell, so nothing remounts when the runtime arrives.
 */
function BotChatSession({
  projectId,
  bot,
  chat,
  confirmed,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: BotChatState;
  /** This mount's chat read has answered with this session: sends are allowed. */
  confirmed: boolean;
  layout: BotLayoutState;
}) {
  const sessionId = chat.session_id;
  const session = useSession(projectId, sessionId);
  // The route names the Bot, not the session: say the session is on screen, so its notifications stay quiet.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  // A turn that ends changes the Bot's status ("Working" → idle) and its list row: read both again.
  const queryClient = useQueryClient();
  const wasBusy = useRef(session.isBusy);
  const botId = bot.bot_id;
  useEffect(() => {
    if (wasBusy.current && !session.isBusy) {
      void queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, botId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
    }
    wasBusy.current = session.isBusy;
  }, [session.isBusy, queryClient, projectId, botId]);
  const runtimeSessionId = session.runtimeSessionId ?? null;
  const panelSessionId = runtimeSessionId ?? session.sessionId;
  return (
    <ProjectScope projectId={projectId} sessionId={session.sessionId}>
      <SessionPanelProvider
        sessionId={panelSessionId}
        projectId={projectId}
        projectSessionId={session.sessionId}
        isSessionBusy={session.isBusy}
        booting={!session.switched || !runtimeSessionId}
      >
        <PanelSessionSync sessionId={panelSessionId} projectSessionId={session.sessionId} transient={!runtimeSessionId} />
        <BotLayout projectId={projectId} bot={bot} layout={layout}>
          <BotConversation
            bot={bot}
            session={session}
            previousSessionIds={chat.previous_session_ids}
            memberCount={chat.member_count}
            confirmed={confirmed}
          />
        </BotLayout>
      </SessionPanelProvider>
    </ProjectScope>
  );
}

/** Tells the panel stores which session owns the right side (what `SessionWorkspace` does for a session page). */
function PanelSessionSync(props: { sessionId: string; projectSessionId: string; transient: boolean }) {
  useSessionPanelSessionSync(props);
  return null;
}

type PanelMode = 'details' | 'file';

function readPanelTab(): BotPanelTab | null {
  try {
    const stored = window.localStorage.getItem(PANEL_TAB_KEY);
    // A tab the panel no longer has (v0's Media, or Apps and Settings before the Bot modal) reads as none.
    return BOT_PANEL_TABS.has(stored as BotPanelTab) ? (stored as BotPanelTab) : null;
  } catch {
    return null;
  }
}

function writePanelTab(tab: BotPanelTab) {
  try {
    window.localStorage.setItem(PANEL_TAB_KEY, tab);
  } catch {
    // Storage off: the tab is remembered only while the page is open.
  }
}

/** Whether a dialog, menu or popover is open: a page shortcut then belongs to it. */
function overlayOpen(): boolean {
  return hasOpenFloatingLayer() || !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
}

/** The panel and settings state of one Bot page, held above every loading stage (`BotView`). */
interface BotLayoutState {
  detailsOpen: boolean;
  setDetailsOpen: Dispatch<SetStateAction<boolean>>;
  tab: BotPanelTab;
  setTabState: Dispatch<SetStateAction<BotPanelTab>>;
  settingsPane: AgentEditorRow | null;
  setSettingsPane: (pane: AgentEditorRow | null) => void;
  /** The thread a link or a notification names (`?thread=<root>`); null: none. The chat scrolls to it. */
  linkedThreadId: string | null;
  /** Drop `?thread=` from the URL: the chat showed it. */
  dropThreadLink: () => void;
}

function useBotLayoutState(botId: string): BotLayoutState {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [tab, setTabState] = useState<BotPanelTab>(() => readPanelTab() ?? 'tasks');
  // The settings dialog belongs to one Bot: a switch to another closes it.
  const [settings, setSettings] = useState<{ botId: string; pane: AgentEditorRow | null }>({ botId, pane: null });
  const setSettingsPane = useCallback((pane: AgentEditorRow | null) => setSettings({ botId, pane }), [botId]);
  // A link or a notification names a thread (`?thread=<root>`): the chat scrolls to it, then the URL is the chat's own again.
  const params = useUiSearchParams();
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const linkedThreadId = params?.get('thread') || null;
  const dropThreadLink = useCallback(() => {
    const next = new URLSearchParams(params?.toString() ?? '');
    if (!next.has('thread')) return;
    next.delete('thread');
    const query = next.toString();
    navigate(query ? `${pathname}?${query}` : pathname, { replace: true });
  }, [params, pathname, navigate]);
  return {
    detailsOpen,
    setDetailsOpen,
    tab,
    setTabState,
    settingsPane: settings.botId === botId ? settings.pane : null,
    setSettingsPane,
    linkedThreadId,
    dropThreadLink,
  };
}

/**
 * The chat beside one right panel. The panel shows the details or a file,
 * never both: a file the chat opens takes the panel, and closing it brings
 * back the details if they were open before. The panel button and ⌘I open
 * the details, close them, or swap a file for them. The gear opens the agent
 * editor dialog on General (a viewer who may not configure the Bot has no gear).
 */
function BotLayout({
  projectId,
  bot,
  layout,
  threadsWorking,
  children,
}: {
  projectId: string;
  bot: Bot;
  layout: BotLayoutState;
  /** Set on a threaded chat: how many of its threads' workers run (`BotHeader`). Absent: a session chat. */
  threadsWorking?: number;
  children: ReactNode;
}) {
  const sessionPanel = useOptionalSessionPanel();
  // A chat with threads mounts no session: a file or an artifact it opens shows here (`ChatSidePanel`).
  const opened = useChatSidePanel(sessionPanel ? null : bot.bot_id);
  // A file, an artifact, or the session panel's own views (the browser, the files, the terminal) hold the panel.
  const fileOpen = !!opened || !!sessionPanel?.detail || !!sessionPanel?.terminalOpen;
  const closeDetail = sessionPanel?.closeDetail;
  const closeTerminal = sessionPanel?.closeTerminal;
  const closeFile = useCallback(() => {
    closeChatSidePanel();
    closeDetail?.();
    closeTerminal?.();
  }, [closeDetail, closeTerminal]);
  const { detailsOpen, setDetailsOpen, tab, setTabState, settingsPane, setSettingsPane } = layout;
  // Matches `canOpenAgentEditorDialog(bot)` without eagerly pulling the editor module graph.
  const canConfigure = bot.access.configure;
  // The gear opens the agent editor on General; a viewer who may not configure the agent has no gear.
  const openSettings = useMemo(() => (canConfigure ? () => setSettingsPane('general') : undefined), [canConfigure, setSettingsPane]);
  const connectApps = useMemo(() => (canConfigure ? () => setSettingsPane('connections') : undefined), [canConfigure, setSettingsPane]);
  const setTab = useCallback(
    (next: BotPanelTab) => {
      setTabState(next);
      writePanelTab(next);
    },
    [setTabState],
  );
  const mode: PanelMode | null = fileOpen ? 'file' : detailsOpen ? 'details' : null;
  // Full screen: the same panel, restyled, so a live shell keeps its connection.
  const expanded = usePanelFullScreen(mode === 'file');

  // `?pane=tasks` (a task's chip in the chat, a link): the details open on Tasks, over a file if one held the panel.
  // The task itself (`?task=`) is the Tasks view's own URL state.
  const params = useUiSearchParams();
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const pane = params?.get('pane') ?? null;
  const linkedTask = params?.get('task') ?? null;
  // Read through a ref: the effect runs when the link changes, never because the file panel's callbacks did.
  const openTasksPane = useRef(() => {});
  // Runs before the effect below (effects run in order), so it always calls the latest callbacks.
  useEffect(() => {
    openTasksPane.current = () => {
      closeFile();
      setTabState('tasks');
      setDetailsOpen(true);
    };
  });
  useEffect(() => {
    if (pane === 'tasks') openTasksPane.current();
  }, [pane, linkedTask]);
  // Leaving Tasks (closing the panel, or Folder) drops the pane from the URL, so a reload opens the chat as left.
  const leavePane = useCallback(() => {
    if (pane) navigate(pathname, { replace: true });
  }, [pane, navigate, pathname]);
  // The last element that held focus outside the panel (a task's chip, the header's Tasks button, the composer):
  // closing the panel hands focus back to it, so the keyboard never lands on nothing.
  const beforePanel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && !target.closest('[data-bot-panel]')) beforePanel.current = target;
    };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);
  const closeDetails = useCallback(() => {
    const focused = document.activeElement;
    const inPanel = !focused || focused === document.body || !!focused.closest('[data-bot-panel]');
    if (inPanel && beforePanel.current?.isConnected) beforePanel.current.focus({ preventScroll: true });
    setDetailsOpen(false);
    leavePane();
  }, [setDetailsOpen, leavePane]);
  const changeTab = useCallback(
    (next: BotPanelTab) => {
      setTab(next);
      if (next !== 'tasks') leavePane();
    },
    [setTab, leavePane],
  );
  // The header's Tasks button: the details on Tasks, or closed when they already show Tasks.
  const tasksShown = mode === 'details' && tab === 'tasks';
  const toggleTasks = useCallback(() => {
    if (tasksShown) return closeDetails();
    if (fileOpen) closeFile();
    setTab('tasks');
    setDetailsOpen(true);
  }, [tasksShown, closeDetails, fileOpen, closeFile, setTab, setDetailsOpen]);
  // The header's Needs you button: the same rule, on the Needs you list.
  const needsShown = mode === 'details' && tab === 'needs';
  const toggleNeeds = useCallback(() => {
    if (needsShown) return closeDetails();
    if (fileOpen) closeFile();
    setTabState('needs');
    setDetailsOpen(true);
  }, [needsShown, closeDetails, fileOpen, closeFile, setTabState, setDetailsOpen]);

  const toggleDetails = useCallback(() => {
    if (fileOpen) {
      closeFile();
      setDetailsOpen(true);
    } else if (detailsOpen) {
      closeDetails();
    } else {
      if (tab === 'needs') setTabState('tasks');
      setDetailsOpen(true);
    }
  }, [fileOpen, closeFile, setDetailsOpen, detailsOpen, closeDetails, tab, setTabState]);

  // ⌘I / Ctrl+I: the same rule as the panel button. The desktop shell sends it as a command from inside a preview frame.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key !== 'i' && event.key !== 'I') return;
      // A dialog or menu on top owns the keyboard: the panel behind it does not toggle.
      if (overlayOpen()) return;
      event.preventDefault();
      toggleDetails();
    };
    const onCommand = (event: Event) => {
      if ((event as CustomEvent<string>).detail === 'toggle-right-panel' && !overlayOpen()) toggleDetails();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('kortix-desktop-command', onCommand);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('kortix-desktop-command', onCommand);
    };
  }, [toggleDetails]);

  // Esc closes the details when focus is not in a field, a menu or a dialog, and nothing in the panel took the key.
  // A file closes on its own Esc (the viewer's).
  useEffect(() => {
    if (mode !== 'details') return;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
      // After every listener has seen the key: the Tasks view's own Esc (a task's detail back to the list) wins.
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        if (!event.defaultPrevented) closeDetails();
      }, 0);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(closeTimer);
      window.removeEventListener('keydown', onKey);
    };
  }, [mode, closeDetails]);

  return (
    <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:bot-panel-split" className="relative min-h-0 flex-1 overflow-hidden">
      <ResizablePanel
        id="bot-chat"
        order={1}
        minSize={35}
        defaultSize={65}
        className={cn('flex min-w-0 flex-col', mode && 'max-xl:hidden')}
        aria-hidden={expanded || undefined}
        inert={expanded || undefined}
      >
        <BotHeader
          projectId={projectId}
          bot={bot}
          panelOpen={mode !== null}
          tasksShown={tasksShown}
          needsShown={needsShown}
          onToggleDetails={toggleDetails}
          onToggleTasks={toggleTasks}
          onToggleNeeds={toggleNeeds}
          onOpenSettings={openSettings}
          threadsWorking={threadsWorking}
        />
        {children}
      </ResizablePanel>
      {mode ? (
        <>
          {/* A 1px hairline with a 12px hit strip. */}
          <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3 max-xl:hidden" />
          <ResizablePanel
            // A file reads wider than the details: its own panel, with its own kept width.
            key={mode === 'file' ? 'file' : 'details'}
            id={mode === 'file' ? 'bot-file' : 'bot-details'}
            order={2}
            minSize={25}
            maxSize={mode === 'file' ? 65 : 50}
            defaultSize={mode === 'file' ? 50 : 35}
            // Full screen: out of the split and over the chat, edge to edge.
            className={cn('bg-background flex min-w-0 flex-col', expanded && 'absolute inset-0 z-[35]')}
          >
            {mode === 'file' ? (
              <Suspense fallback={<PanelLoading />}>
                {opened ? <ChatSidePanel target={opened} /> : <SessionDetailPanel />}
              </Suspense>
            ) : (
              <Suspense fallback={<PanelLoading />}>
                <BotPanel projectId={projectId} bot={bot} tab={tab} onTabChange={changeTab} onClose={closeDetails} onConnectApps={connectApps} />
              </Suspense>
            )}
          </ResizablePanel>
        </>
      ) : null}
      {canConfigure && settingsPane !== null ? (
        <Suspense fallback={null}>
          <AgentEditorDialog
            projectId={projectId}
            bot={bot}
            row={settingsPane}
            onRowChange={setSettingsPane}
            onOpenChange={(open) => setSettingsPane(open ? (settingsPane ?? 'general') : null)}
          />
        </Suspense>
      ) : null}
    </ResizablePanelGroup>
  );
}

/**
 * The Bot's mark and name at the leading edge, and what the Bot does now (only while it works).
 * A DM is one person and the Bot, so there are no faces, no lock and no
 * Share. At the right, in this order: Needs you with its count (only while
 * something waits; the details panel on that list), then, fixed, Tasks (the details panel on
 * Tasks), the gear, and the details panel button (⌘I). Tasks carries no
 * count: the sidebar's Tasks row is the one place that counts them.
 */
function BotHeader({
  projectId,
  bot,
  panelOpen,
  tasksShown,
  needsShown,
  onToggleDetails,
  onToggleTasks,
  onToggleNeeds,
  onOpenSettings,
  threadsWorking,
}: {
  projectId: string;
  bot: Bot;
  /**
   * Set on a threaded chat: how many threads' workers run. Absent: `bot.status`
   * says the chat works.
   */
  threadsWorking?: number;
  /** The right panel is open: it holds its own close, so the toggle hides. */
  panelOpen: boolean;
  /** The details panel shows Tasks: the Tasks button reads pressed. */
  tasksShown: boolean;
  /** The details panel shows Needs you: its button reads pressed. */
  needsShown: boolean;
  onToggleDetails: () => void;
  onToggleTasks: () => void;
  onToggleNeeds: () => void;
  /** Opens the agent editor dialog; absent: the viewer cannot configure the Bot. */
  onOpenSettings?: () => void;
}) {
  const t = useTranslations('botPage');
  // What it works on now: each thread and each task that runs (a session chat's own run never settles, so it does not count). The chat's own read of the runs, shared.
  const botRuns = useBotRuns(projectId, bot.bot_id);
  const running = useMemo(
    () => (botRuns.data ?? []).filter((run) => run.trigger === 'child' && run.status === 'running').length,
    [botRuns.data],
  );
  // Only "working": a Bot that waits shows one "Needs you", the button with the feed's count.
  // It stays in view when the chat is scrolled away from its end, where the working rows are.
  const things = running + (threadsWorking ?? 0);
  const working = things > 0 || (threadsWorking === undefined && bot.status === 'working');
  const liveStatus = things > 1 ? t('header.workingOn', { count: things }) : working ? t('status.working') : null;
  const botsHref = uiRoutes().bots?.(projectId);
  const sidebar = useOptionalSidebar();
  const needsYou = bot.needs_you_count ?? 0;
  // The v2 Agent page: the name at the leading edge, with its tabs. Without the flag the bar is as it was.
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  return (
    // The session page's bar height, without its rule: the messages dissolve under the bar
    // (the conversation's top fade). `kx-titlebar-row` clears the desktop window controls,
    // as on the session header.
    <div
      className={cn(BOT_BAR, 'relative gap-2 px-2')}
      data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}
    >
      {v2 ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 px-1">
            {botsHref ? (
              <Button asChild variant="ghost" size="icon" className="md:hidden">
                <Link href={botsHref} aria-label={t('backToBots')}>
                  <CaretLeftIcon />
                </Link>
              </Button>
            ) : null}
            {/* The way back to a collapsed sidebar: the chat has no other bar to hold it. */}
            <SidebarToggle />
            {/* Who the chat is with, at the bar's leading edge: the mark and the name. The name opens the
                Agent's settings; a person who cannot change them gets the details panel. */}
            <button
              type="button"
              onClick={onOpenSettings ?? onToggleDetails}
              aria-label={onOpenSettings ? t('header.settings') : t('chatHeader.details')}
              aria-haspopup={onOpenSettings ? 'dialog' : undefined}
              className="text-foreground hover:bg-hover focus-visible:ring-ring duration-fast flex h-[29px] min-w-0 items-center gap-2 rounded-lg pr-2 pl-1 text-sm font-medium transition-colors outline-none select-none focus-visible:ring-2"
            >
              <BotMarkTile bot={bot} size={14} tile={20} />
              <h1 className="min-w-0 truncate">{bot.name}</h1>
            </button>
            {/* Chat and what the person keeps beside it, then the "+" that adds more. */}
            <span aria-hidden className="bg-border mx-1 h-4 w-px shrink-0" />
            <BotTabs projectId={projectId} botId={bot.bot_id} />
            <BotAddMenu projectId={projectId} botId={bot.bot_id} canConfigure={bot.access.configure} />
            {/* What it works on now, after the name. */}
            {liveStatus ? (
              <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 truncate ps-1 text-xs tabular-nums">
                <BotStatusDot status={working ? 'working' : bot.status} className="flex items-center" />
                {liveStatus}
              </span>
            ) : null}
          </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
            {botsHref ? (
              <Button asChild variant="ghost" size="icon" className="md:hidden">
                <Link href={botsHref} aria-label={t('backToBots')}>
                  <CaretLeftIcon />
                </Link>
              </Button>
            ) : null}
            {/* The way back to a collapsed sidebar: the chat has no other bar to hold it. */}
            <SidebarToggle />
            {/* What it works on now, at the bar's leading edge: the centre holds who it is. */}
            {liveStatus ? (
              <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 truncate text-xs tabular-nums">
                <BotStatusDot status={working ? 'working' : bot.status} className="flex items-center" />
                {liveStatus}
              </span>
            ) : null}
          </div>
          {/* Who the chat is with, centred and hanging below the bar: the mark, then its name in a pill that opens
              the settings. The messages dissolve under both (the conversation's top fade). */}
          <div className="pointer-events-none absolute top-2 left-1/2 z-20 flex max-w-[50%] -translate-x-1/2 flex-col items-center gap-1">
            <BotMarkTile bot={bot} size={21} tile={40} />
            {/* The name opens the Agent's settings; a person who cannot change them gets the details panel. */}
            <button
              type="button"
              onClick={onOpenSettings ?? onToggleDetails}
              aria-label={onOpenSettings ? t('header.settings') : t('chatHeader.details')}
              aria-haspopup={onOpenSettings ? 'dialog' : undefined}
              className="bg-background text-foreground hover:bg-hover focus-visible:ring-ring pointer-events-auto flex h-7 max-w-full min-w-0 items-center gap-0.5 rounded-full border pr-2 pl-3 text-sm font-medium outline-none transition-colors duration-(--duration-fast) select-none focus-visible:ring-2"
            >
              <h1 className="min-w-0 truncate">{bot.name}</h1>
              <CaretRightIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />
            </button>
          </div>
        </>
      )}
      <div className="flex shrink-0 items-center gap-px">
        {/* Only while something waits: what this Agent needs from the viewer, in the right panel. */}
        {v2 && needsYou > 0 ? (
          <Button variant="ghost" aria-pressed={needsShown} className={cn('me-1 gap-1.5 font-normal', needsShown && 'bg-active')} onClick={onToggleNeeds}>
            {t('status.waiting')}
            <span className="bg-kortix-yellow/15 text-foreground min-w-5 rounded-sm px-1 text-center text-xs font-medium tabular-nums">{needsYou}</span>
          </Button>
        ) : null}
        <Hint side="bottom" label={t('tabs.work')}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('tabs.work')}
            aria-pressed={tasksShown}
            className={cn(tasksShown && 'bg-active')}
            onClick={onToggleTasks}
          >
            <ListChecksIcon />
          </Button>
        </Hint>
        {onOpenSettings ? (
          <Hint side="bottom" label={t('header.settings')}>
            <Button variant="ghost" size="icon" aria-label={t('header.settings')} aria-haspopup="dialog" onClick={onOpenSettings}>
              <GearSixIcon />
            </Button>
          </Hint>
        ) : null}
        {panelOpen ? null : (
          <Hint
            side="bottom"
            label={
              <span className="flex items-center gap-1.5">
                {t('chatHeader.details')}
                <KbdGroup>
                  <Kbd>{MOD_KEY}</Kbd>
                  <Kbd>I</Kbd>
                </KbdGroup>
              </span>
            }
          >
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('chatHeader.details')}
              aria-keyshortcuts="Meta+I Control+I"
              onClick={onToggleDetails}
            >
              {/* Mirrored: the panel it opens is on the right. */}
              <SidebarGlyph mirrored />
            </Button>
          </Hint>
        )}
      </div>
    </div>
  );
}
