'use client';

import { ApiError, deleteSessionReminder, type Bot, type BotTask } from '@kortix/sdk';
import { qk, useBotMessages, useBots, useBotTasks, useFeatureFlag, usePrefetchBotTask, useBotSuggestionsRequestedAt, useRequestBotSuggestions, useUpdateBotTask } from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { hasOpenFloatingLayer } from '../../../lib/z-stack';
import { Button } from '../../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../../../primitives/dropdown-menu';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../../primitives/resizable';
import { Tabs, TabsList, TabsTrigger } from '../../../primitives/tabs';
import { errorToast, infoToast } from '../../../primitives/toast';
import { useUiParams, useUiPathname, useUiSearchParams, useUiShallowNavigate } from '../../../providers/ui-provider';
import { isMyKortixBot } from '../../../lib/bot-identity';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import { ProjectPageHeader } from '../../../internal/layout/project-page-header';
import { SidebarToggle } from '../../../internal/layout/sidebar-toggle';
import {
  groupTasks,
  newestBotPost,
  nextAfterRemoval,
  pagerOf,
  readTasksUrl,
  scheduledTasks,
  stepTask,
  taskKeyAction,
  tasksUrl,
  visibleTasks,
  walkableIds,
  type TaskGroup,
  type TaskGroupId,
  type TasksTab,
} from './task-model';
import { TaskDetail, TaskDetailSkeleton } from './task-detail';
import { retryAtOf, TaskQuickAdd } from './task-quick-add';
import { TaskRow, TaskRowSkeleton } from './task-row';
import { useTaskWhen } from './task-status';
import { SuggestButton, SuggestionList, SuggestionRow, useSuggestionWait } from './task-suggestions';

/** The split layout from this container width (the `lg` breakpoint, measured on the view, not the window). */
const SPLIT_FROM_PX = 1024;
/** Rows a loading list draws. */
const SKELETON_ROWS = 4;
/** An agent post this recent is an answer; an older one is history that loaded. */
const RECENT_POST_MS = 120_000;
/** How long a cancelled row may still stand before its list reads again. */
const CANCEL_SETTLE_MS = 5_000;
const NONE_FOLDED: ReadonlySet<TaskGroupId> = new Set();

type BotFace = Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'>;

export interface TasksViewProps {
  /** The workspace. Absent: the route's `[id]` (the Bot panel mounts the view inside its route). */
  projectId?: string;
  /**
   * `split`: list and detail side by side (the page at `lg` and wider).
   * `stack`: the list fills the pane and a task replaces it (below `lg`, and
   * in a Bot's panel). `auto` (default): split from 1024px of the view's own width.
   */
  layout?: 'auto' | 'split' | 'stack';
  /** `botId`: one Bot's tasks (its panel): no Bot filter, no Bot chip, no Bot mark on the rows. */
  scope?: { botId?: string | null };
  /**
   * The host's own controls at the end of a task's header in the stack layout (a panel's close button):
   * the task's header is then the pane's one header row.
   */
  detailTrailing?: ReactNode;
  /** Classes of that header row (the desktop title bar's row class in a panel). */
  detailHeaderClassName?: string;
  /** Opens where the person connects an app to the Bot (its editor's Connections). Absent: they may not. */
  onConnectApps?: () => void;
  /**
   * The page's title (the Tasks page). Split: it heads the list pane, level with the detail's control row,
   * and no full-width header sits above them. Stack: the page header on top. Absent (a Bot's panel): no title.
   */
  title?: string;
}

/**
 * The Tasks view (flag `kortix_v2_ux`): the caller's tasks with their Bots.
 * One component, two layouts (`layout`). The URL holds the state: `?task`
 * (the open task), `?view=scheduled|done` and `?bot` (page only), so Back
 * and Forward walk the selection and every state is a link.
 *
 * The list: the All, Scheduled and Suggested tabs, the Bot filter (page, 2+
 * Bots), the quick-add field, then the groups (Needs you, Failed, Ready for
 * review, Working, Scheduled; Done folded). Suggested lists what the Bot
 * proposes: Start starts one, the × dismisses it, and "Suggest tasks" asks
 * the Bot to look again. The keyboard: `c` adds, j/k or ↓/↑ move, ⏎ opens,
 * ⌘⏎ marks as done, Esc goes back.
 */
export function TasksView({ projectId: projectIdProp, layout = 'auto', scope, detailTrailing, detailHeaderClassName, onConnectApps, title }: TasksViewProps) {
  const params = useUiParams<{ id?: string }>();
  const projectId = projectIdProp ?? params.id ?? '';
  const t = useTranslations('botTasks');
  const remindersOn = useFeatureFlag(projectId, 'reminders').enabled;
  const pathname = useUiPathname();
  const search = useUiSearchParams();
  const navigate = useUiShallowNavigate();
  const url = readTasksUrl(search);
  const scoped = scope?.botId ?? null;
  const botFilter = scoped ?? url.botId;
  const tab: TasksTab = url.tab === 'scheduled' && !remindersOn ? 'all' : url.tab;
  const base = `${pathname}${search.toString() ? `?${search.toString()}` : ''}`;
  const hrefOf = useCallback((state: Partial<typeof url>) => tasksUrl(base, { ...url, ...state }), [base, url]);

  // Width decides the layout in `auto`: the view's own box, so the page and a wide panel agree.
  const root = useRef<HTMLDivElement | null>(null);
  const [wide, setWide] = useState(layout === 'split');
  useLayoutEffect(() => {
    if (layout !== 'auto' || !root.current) return;
    const node = root.current;
    const measure = () => setWide(node.getBoundingClientRect().width >= SPLIT_FROM_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [layout]);
  const shape: 'split' | 'stack' = layout === 'auto' ? (wide ? 'split' : 'stack') : layout;

  // Reads: the open list (the sidebar counts read the same entry), Done for its folded group, Scheduled on its tab.
  const open = useBotTasks(projectId, { view: 'open', botId: botFilter });
  const done = useBotTasks(projectId, { view: 'done', botId: botFilter, enabled: tab === 'all' });
  const scheduled = useBotTasks(projectId, { view: 'scheduled', botId: botFilter, enabled: tab === 'scheduled' });
  // Read ahead once the open list says there are some: the tab then opens from cache.
  const suggested = useBotTasks(projectId, { view: 'suggested', botId: botFilter, enabled: tab === 'suggested' || (open.data?.counts.suggested ?? 0) > 0 });
  const bots = useBots(projectId);
  const prefetch = usePrefetchBotTask(projectId);
  const update = useUpdateBotTask(projectId);

  const usable: BotFace[] = useMemo(() => (bots.data ?? []).filter((bot) => !bot.archived_at), [bots.data]);
  const botOf = useMemo(() => new Map(usable.map((bot) => [bot.bot_id, bot] as const)), [usable]);
  const myKortix = usable.find((bot) => isMyKortixBot(bot))?.bot_id ?? usable[0]?.bot_id ?? null;
  const [addBot, setAddBot] = useState<string | null>(null);
  const addBotId = scoped ?? addBot ?? botFilter ?? myKortix;

  const [folded, setFolded] = useState<ReadonlySet<TaskGroupId>>(() => (url.doneOpen ? new Set() : new Set(['done'])));
  const groups: TaskGroup[] = useMemo(() => {
    // The Suggested tab draws its own list; its rows are one group here, so the pager and j/k walk them.
    if (tab === 'suggested') {
      const rows = suggested.data?.tasks ?? [];
      return rows.length ? [{ id: 'suggested', tasks: rows }] : [];
    }
    if (tab === 'scheduled') {
      const rows = scheduledTasks(scheduled.data?.tasks ?? []);
      return rows.length ? [{ id: 'scheduled', tasks: rows }] : [];
    }
    // All: the open work, then what the Bot suggests, then Done.
    return groupTasks([...(open.data?.tasks ?? []), ...(suggested.data?.tasks ?? []), ...(done.data?.tasks ?? [])]);
  }, [tab, open.data, done.data, scheduled.data, suggested.data]);
  // The Scheduled tab draws one list with no header to fold: every row of it is visible.
  const visible = useMemo(() => visibleTasks(groups, tab === 'scheduled' ? NONE_FOLDED : folded), [groups, folded, tab]);
  // The pager and j/k walk the tasks; a chat reminder row opens no task.
  const ids = useMemo(() => walkableIds(visible), [visible]);
  const active = tab === 'scheduled' ? scheduled : tab === 'suggested' ? suggested : open;
  const loading = !active.data && active.isLoading;
  const failed = !active.data && active.isError;

  // With no `?task`, the split layout opens the first row; the stack layout shows the list.
  const selected = url.taskId ?? (shape === 'split' ? (visible.find((task) => task.kind === 'task')?.task_id ?? null) : null);
  const selectedRow = visible.find((task) => task.task_id === selected) ?? groups.flatMap((group) => group.tasks).find((task) => task.task_id === selected);
  // Rows name their Bot, and the filter shows, once the person's tasks span two Bots.
  const taskBots = useMemo(
    () =>
      new Set(
        [...(open.data?.tasks ?? []), ...(done.data?.tasks ?? []), ...(scheduled.data?.tasks ?? []), ...(suggested.data?.tasks ?? [])].map((task) => task.bot_id),
      ),
    [open.data, done.data, scheduled.data, suggested.data],
  );
  const showBot = !scoped && taskBots.size > 1;
  const now = useNow();
  const crossBot = (task: Pick<BotTask, 'bot_id'>) => (showBot ? (botOf.get(task.bot_id) ?? null) : null);

  const select = useCallback((taskId: string | null, replace = false) => navigate(hrefOf({ taskId }), { replace }), [navigate, hrefOf]);
  const toggleGroup = (id: TaskGroupId) => {
    setFolded((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  type TaskAction = (task: BotTask) => void;
  const retry = useRef<{ done: TaskAction; archive: TaskAction; start: TaskAction; dismiss: TaskAction; ask: () => void }>({
    done: () => {},
    archive: () => {},
    start: () => {},
    dismiss: () => {},
    ask: () => {},
  });
  const markDone = useCallback(
    (task: BotTask) => {
      // The split layout moves to the next task; the stack layout (a panel, a narrow page) goes back to its list.
      const after = task.task_id === selected ? (shape === 'split' ? nextAfterRemoval(ids, task.task_id) : null) : undefined;
      update.mutate(
        { taskId: task.task_id, input: { state: 'done' } },
        {
          onSuccess: () =>
            infoToast(t('toast.done'), {
              description: task.title,
              actions: [{ label: t('toast.undo'), onClick: () => update.mutate({ taskId: task.task_id, input: { state: 'started' } }) }],
            }),
          onError: () => errorToast(t('toast.doneFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => retry.current.done(task) }] }),
        },
      );
      if (after !== undefined) select(after, true);
    },
    [update, selected, ids, shape, select, t],
  );
  const queryClient = useQueryClient();
  /** Every task list of the workspace (each view, each Bot filter) and its reminders read again. */
  const refreshLists = useCallback(() => {
    if (!projectId) return;
    void queryClient.invalidateQueries({ queryKey: qk.project.botTaskLists(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.project.reminders(projectId) });
  }, [queryClient, projectId]);
  const cancelling = useRef(new Set<string>());
  // One request per row, each with its own outcome.
  const cancelReminder = useCallback(
    (task: BotTask) => {
      if (!projectId || !task.session_id || cancelling.current.has(task.task_id)) return;
      // A reminder whose time has passed fired, or fires now: it is no longer one to cancel. Show where it went.
      if (task.next_at && Date.parse(task.next_at) <= Date.now()) return refreshLists();
      cancelling.current.add(task.task_id);
      deleteSessionReminder(projectId, task.session_id, task.task_id)
        .then(() => infoToast(t('toast.reminderCancelled'), { description: task.title }))
        .catch(() => errorToast(t('toast.reminderNotCancelled')))
        .finally(() => {
          refreshLists();
          // The row leaves with the refetch: a second press before that is the same cancel.
          setTimeout(() => cancelling.current.delete(task.task_id), CANCEL_SETTLE_MS);
        });
    },
    [projectId, refreshLists, t],
  );
  const archive = useCallback(
    (task: BotTask) => {
      // The split layout moves to the next task; the stack layout (a panel, a narrow page) goes back to its list.
      const after = task.task_id === selected ? (shape === 'split' ? nextAfterRemoval(ids, task.task_id) : null) : undefined;
      update.mutate(
        { taskId: task.task_id, input: { state: 'archived' } },
        {
          onSuccess: () => infoToast(t('toast.archived'), { description: task.title, actions: [{ label: t('toast.undo'), onClick: () => update.mutate({ taskId: task.task_id, input: { state: 'started' } }) }] }),
          onError: () => errorToast(t('toast.archiveFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => retry.current.archive(task) }] }),
        },
      );
      if (after !== undefined) select(after, true);
    },
    [update, selected, ids, shape, select, t],
  );

  // Suggestions. The tab's count comes with the open list (every tab shows it); on the tab itself, from its rows.
  const when = useTaskWhen();
  const suggestions = suggested.data?.tasks ?? [];
  const suggestedCount = suggested.data ? suggestions.length : (open.data?.counts.suggested ?? 0);
  // The Bot whose suggestions the list shows is the one asked: the panel's Bot, else the filter, else the quick-add Bot.
  const askBotId = scoped ?? botFilter ?? addBotId;
  const askBot = askBotId ? (botOf.get(askBotId) ?? null) : null;
  const request = useRequestBotSuggestions(projectId, askBotId ?? '');
  // The SDK keeps when this page asked and re-reads the list from then; a refusal takes the time back.
  // In one Bot's panel its chat is beside the list: the Bot's answer there ends the wait. Cache only: the chat reads it.
  const chat = useBotMessages(projectId, scoped ? askBotId : null, { enabled: false });
  const newestPost = useMemo(() => newestBotPost(chat.messages), [chat.messages]);
  const wait = useSuggestionWait(useBotSuggestionsRequestedAt(projectId, askBotId).data, suggestedCount, newestPost);
  // The Bot's answer is when its work shows: a reminder it set, a task it started or finished. Read the lists again then.
  // Only in a Bot's panel, where the chat is beside the list; the Tasks page keeps its poll.
  const postSeq = newestPost?.seq ?? null;
  const postAt = newestPost?.at ?? 0;
  const seenPost = useRef<{ bot: string | null; seq: number | null }>({ bot: null, seq: null });
  useEffect(() => {
    const seen = seenPost.current;
    if (seen.bot === askBotId && seen.seq === postSeq) return;
    // The first post seen for a Bot can be history that loaded: it counts only when recent (the panel opened just after an answer).
    const first = seen.bot !== askBotId || seen.seq === null;
    seenPost.current = { bot: askBotId, seq: postSeq };
    if (postSeq === null || (first && Date.now() - postAt > RECENT_POST_MS)) return;
    refreshLists();
  }, [askBotId, postSeq, postAt, refreshLists]);
  // What the server said to the last request: the apps the Bot looks through, or that it holds none.
  const [asked, setAsked] = useState<{ botId: string; requested: boolean; apps: string[] } | null>(null);
  const answer = asked && asked.botId === askBotId ? asked : null;
  const connectApps = useMemo(
    () =>
      onConnectApps
        ? () => {
            // Back to "Suggest tasks" behind the editor: the person asks again once an app is connected.
            setAsked(null);
            onConnectApps();
          }
        : undefined,
    [onConnectApps],
  );
  const ask = useCallback(() => {
    if (!askBotId) return;
    request.mutate(undefined, {
      onSuccess: (result) => setAsked({ botId: askBotId, requested: result.requested, apps: result.apps }),
      onError: (error) => {
        // The chat already holds the most suggestions it keeps: the person clears one first.
        if (error instanceof ApiError && error.code === 'bot_suggestion_limit') return errorToast(t('toast.suggestLimit'));
        errorToast(t('toast.suggestFailed', { bot: askBot?.name ?? t('add.yourBot') }), { actions: [{ label: t('toast.retry'), onClick: () => retry.current.ask() }] });
      },
    });
    if (tab !== 'suggested') navigate(hrefOf({ tab: 'suggested', taskId: null, doneOpen: false }), { replace: true });
  }, [askBotId, askBot, request, tab, navigate, hrefOf, t]);
  const startSuggestion = useCallback(
    (task: BotTask) =>
      update.mutate(
        { taskId: task.task_id, input: { state: 'started' } },
        {
          onSuccess: () => infoToast(t('toast.started'), { description: task.title, actions: [{ label: t('row.open'), onClick: () => select(task.task_id) }] }),
          onError: (error) => {
            // A start limit names when it lifts: a second try before then is refused again.
            const retryAt = error instanceof ApiError ? retryAtOf(error) : null;
            if (retryAt) return errorToast(t('toast.limit', { time: when(retryAt) }), { description: task.title });
            errorToast(t('toast.startFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => retry.current.start(task) }] });
          },
        },
      ),
    [update, select, t, when],
  );
  const dismissSuggestion = useCallback(
    (task: BotTask) =>
      update.mutate(
        { taskId: task.task_id, input: { state: 'archived' } },
        {
          onSuccess: () =>
            infoToast(t('toast.dismissed'), {
              description: task.title,
              actions: [{ label: t('toast.undo'), onClick: () => update.mutate({ taskId: task.task_id, input: { state: 'suggested' } }) }],
            }),
          onError: () => errorToast(t('toast.dismissFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => retry.current.dismiss(task) }] }),
        },
      ),
    [update, t],
  );
  useLayoutEffect(() => {
    retry.current = { done: markDone, archive, start: startSuggestion, dismiss: dismissSuggestion, ask };
  });

  // Focus follows the stack layout's one pane. A task that opens takes it (its keys work at once: Esc goes
  // back, ⌘⏎ marks as done); back on the list it returns to the task's row, else the first row, else the tabs.
  // Focus in a field (the chat's composer) stays where the person types.
  const lastTask = useRef<string | null>(null);
  useEffect(() => {
    const previous = lastTask.current;
    lastTask.current = url.taskId;
    if (shape !== 'stack' || url.taskId === previous || !root.current) return;
    if (document.activeElement?.closest('input, textarea, select, [contenteditable="true"]')) return;
    const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector) ?? null;
    const target = url.taskId
      ? find('[data-task-detail]')
      : previous
        ? (find(`[data-task-id="${CSS.escape(previous)}"] a`) ?? find('[data-task-rows] a') ?? find('[role="tab"][aria-selected="true"]'))
        : null;
    target?.focus({ preventScroll: true });
  }, [shape, url.taskId]);

  // The keyboard. Never while a menu or a dialog is open, never while typing (`taskKeyAction` drops every key in a field).
  const addRef = useRef<HTMLInputElement | null>(null);
  const keyState = useRef({ ids, selected, shape, focusWalk: shape === 'stack', scoped: !!scoped, open: (id: string) => select(id), done: (_: string) => {} });
  useLayoutEffect(() => {
    keyState.current = {
      ids,
      selected,
      shape,
      // The stack layout has no selection while the list shows: the walk moves focus.
      focusWalk: shape === 'stack',
      scoped: !!scoped,
      open: (id: string) => select(id),
      done: (id: string) => window.dispatchEvent(new CustomEvent('kortix:task-mark-done', { detail: id })),
    };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || hasOpenFloatingLayer() || document.querySelector('[role="dialog"][data-state="open"]')) return;
      const target = event.target as HTMLElement | null;
      const editable = !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      const action = taskKeyAction({ key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, editable, composing: event.isComposing });
      if (!action) return;
      // The view must be on screen: a hidden panel tab does not take the keys.
      if (!root.current || root.current.offsetParent === null) return;
      const state = keyState.current;
      // In a Bot's panel the chat shares the window: the keys act only while focus is in the list.
      if (state.scoped && !root.current.contains(document.activeElement)) return;
      const focused = (document.activeElement?.closest('[data-task-id]') as HTMLElement | null)?.dataset.taskId ?? null;
      // The walk and Enter belong to the rows: focus on a row, or on nothing. A link, a button or a scroll pane
      // elsewhere (the sidebar, the detail) keeps its own Enter and arrow keys.
      const walk = action === 'next' || action === 'prev' || action === 'open';
      const inRows = document.activeElement === document.body || !!document.activeElement?.closest('[data-task-rows]');
      if (walk && !inRows) return;
      if (action === 'open' && target?.closest('a,button,[role="button"]')) return;
      if (action === 'focus-add') {
        if (!addRef.current) return;
        addRef.current.focus();
      }
      else if (action === 'next' || action === 'prev') {
        const to = stepTask(state.ids, state.focusWalk ? focused : state.selected, action);
        if (!to) return;
        if (!state.focusWalk) select(to, true);
        // A task row's link, or a suggestion's Start.
        else document.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(to)}"] :is(a, [data-row-focus])`)?.focus();
      } else if (action === 'open') {
        const id = focused ?? state.selected;
        if (!id || focused) return; // A focused row link opens itself on Enter.
        state.open(id);
      } else if (action === 'done') {
        if (state.selected) state.done(state.selected);
      } else if (action === 'back') {
        // In a Bot's panel the list takes the task's place in history: Back then leaves the panel, not the list.
        if (state.shape === 'stack' && url.taskId) select(null, state.scoped);
        else return;
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [select, url.taskId]);

  const list = (
    <TaskListPane
      tab={tab}
      remindersOn={remindersOn}
      onTab={(next) => navigate(hrefOf({ tab: next, taskId: null, doneOpen: false }), { replace: true })}
      botFilter={scoped || (!showBot && !url.botId) ? null : { bots: usable, value: url.botId, onChange: (botId) => navigate(hrefOf({ botId, taskId: null }), { replace: true }) }}
      // Only the All tab has the add field: a new task starts at once, so it would never show on the other two.
      add={
        projectId && addBotId && tab === 'all' ? (
          <TaskQuickAdd
            ref={addRef}
            projectId={projectId}
            bots={usable}
            botId={addBotId}
            onBotChange={scoped ? undefined : setAddBot}
            onAdded={(taskId) => {
              if (shape === 'split') select(taskId, true);
            }}
          />
        ) : null
      }
      groups={groups}
      folded={folded}
      onToggle={toggleGroup}
      loading={loading}
      failed={failed}
      onRetry={() => void active.refetch()}
      compact={!!scoped}
      suggestedCount={suggestedCount}
      // An empty All tab leads to the suggestions: the ones already there, else it asks the Bot for some.
      onSuggest={
        suggestedCount > 0 ? () => navigate(hrefOf({ tab: 'suggested', taskId: null, doneOpen: false }), { replace: true }) : askBot ? ask : undefined
      }
      // Beside rows it asks for more; the empty tab's own button asks the first time.
      suggest={askBot && suggestions.length > 0 ? <SuggestButton botName={askBot.name} waiting={wait.waiting} onAsk={ask} /> : null}
      suggestions={
        <SuggestionList
          tasks={suggestions}
          loading={loading}
          failed={failed}
          onRetry={() => void suggested.refetch()}
          botName={askBot?.name ?? null}
          waiting={wait.waiting}
          foundNone={wait.foundNone}
          apps={answer?.requested ? answer.apps : []}
          noApps={answer?.requested === false}
          onConnect={connectApps}
          onAsk={ask}
          onStart={startSuggestion}
          onDismiss={dismissSuggestion}
          botOf={crossBot}
          hrefOf={(task) => hrefOf({ taskId: task.task_id })}
          selected={selected}
          onPrefetch={prefetch}
        />
      }
      renderRow={(task) =>
        task.state === 'suggested' ? (
          <SuggestionRow
            key={task.task_id}
            task={task}
            bot={crossBot(task)}
            href={hrefOf({ taskId: task.task_id })}
            selected={task.task_id === selected}
            onPrefetch={prefetch}
            onStart={startSuggestion}
            onDismiss={dismissSuggestion}
          />
        ) : (
        <TaskRow
          key={task.task_id}
          task={task}
          bot={crossBot(task)}
          href={task.kind === 'task' ? hrefOf({ taskId: task.task_id }) : null}
          selected={task.task_id === selected}
          now={now}
          onPrefetch={prefetch}
          onDone={markDone}
          onArchive={archive}
          onCancel={cancelReminder}
          onOpen={(row) => select(row.task_id)}
        />
        )
      }
    />
  );

  const pager = selected ? pagerOf(ids, selected) : null;
  const detail = selected ? (
    <TaskDetail
      key={selected}
      projectId={projectId}
      taskId={selected}
      layout={shape}
      bot={selectedRow ? crossBot(selectedRow) : null}
      pager={pager ? { index: pager.index, total: pager.total, prevHref: pager.prev ? hrefOf({ taskId: pager.prev }) : null, nextHref: pager.next ? hrefOf({ taskId: pager.next }) : null } : null}
      onBack={() => select(null, !!scoped)}
      trailing={shape === 'stack' ? detailTrailing : undefined}
      headerClassName={shape === 'stack' ? detailHeaderClassName : title ? SPLIT_HEADER_CLASS : undefined}
      chatLink={!scoped}
      onDone={markDone}
      onArchive={archive}
      onStart={startSuggestion}
    />
  ) : null;

  return (
    <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {title && shape === 'stack' ? <ProjectPageHeader title={title} /> : null}
      {shape === 'split' ? (
        <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:tasks-split" className="min-h-0 flex-1">
          <ResizablePanel id="tasks-list" order={1} minSize={24} maxSize={40} defaultSize={34} className="flex min-w-0 flex-col">
            {title ? (
              <div className="kx-titlebar-row flex h-12 shrink-0 items-center gap-2 px-3">
                <SidebarToggle />
                <h1 className="text-foreground truncate text-sm font-medium">{title}</h1>
              </div>
            ) : null}
            {list}
          </ResizablePanel>
          <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3" />
          <ResizablePanel id="tasks-detail" order={2} minSize={45} className="flex min-w-0 flex-col">
            {detail ??
              (loading ? (
                <TaskDetailSkeleton layout="split" headerClassName={title ? SPLIT_HEADER_CLASS : undefined} />
              ) : (
                <>
                  {/* The control row stays, empty, so its rule runs on under the title as with a task open. */}
                  {title ? <div aria-hidden className={cn('shrink-0', SPLIT_HEADER_CLASS)} /> : null}
                  <NoneSelected empty={visible.length === 0} />
                </>
              ))}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : detail ? (
        <div data-task-detail tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none">
          {detail}
        </div>
      ) : (
        list
      )}
    </div>
  );
}

/** The detail's control row on the Tasks page: the title row's height, with the one rule under the detail side. */
const SPLIT_HEADER_CLASS = 'h-12 border-b border-border';

/** Now, re-read once a minute: the rows' "9m" moves without a read. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The detail pane with nothing open: one quiet line, or nothing at all beside an empty list. */
function NoneSelected({ empty }: { empty: boolean }) {
  const t = useTranslations('botTasks.detail');
  if (empty) return null;
  return <p className="text-muted-foreground m-auto text-sm">{t('select')}</p>;
}

interface TaskListPaneProps {
  tab: TasksTab;
  remindersOn: boolean;
  onTab: (tab: TasksTab) => void;
  botFilter: { bots: readonly BotFace[]; value: string | null; onChange: (botId: string | null) => void } | null;
  add: ReactNode;
  groups: readonly TaskGroup[];
  folded: ReadonlySet<TaskGroupId>;
  onToggle: (id: TaskGroupId) => void;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  /** In a Bot's panel: the tabs row sits tight under the panel's header. */
  compact: boolean;
  suggestedCount: number;
  /** The empty All tab's one action: to the suggestions, or ask for some. Absent: there is no Bot to ask. */
  onSuggest?: () => void;
  /** "Suggest tasks", at the end of the tabs row on the Suggested tab. */
  suggest: ReactNode;
  /** The Suggested tab's body, with its own four states. */
  suggestions: ReactNode;
  renderRow: (task: BotTask) => ReactNode;
}

/**
 * The list pane: the tabs, with the Bot filter and "Suggest tasks" at the end
 * of their row, the add field (the All tab), then the groups or the
 * suggestions. The tabs, the filter and the field stay mounted in all four
 * states (loading, empty, error, loaded), at the same place.
 */
function TaskListPane({
  tab,
  remindersOn,
  onTab,
  botFilter,
  add,
  groups,
  folded,
  onToggle,
  loading,
  failed,
  onRetry,
  compact,
  suggestedCount,
  onSuggest,
  suggest,
  suggestions,
  renderRow,
}: TaskListPaneProps) {
  const t = useTranslations('botTasks');
  const filterShown = !!botFilter && botFilter.bots.length > 1;
  let body: ReactNode;
  if (tab === 'suggested') {
    body = suggestions;
  } else if (loading) {
    body = (
      <ul aria-busy aria-label={t('title')} className="px-1.5">
        {Array.from({ length: SKELETON_ROWS }, (_, index) => (
          <TaskRowSkeleton key={index} index={index} />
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
  } else if (groups.length === 0) {
    const emptyAction =
      tab === 'scheduled' || !onSuggest ? undefined : (
        <Button variant="outline" onClick={onSuggest}>
          {suggestedCount > 0 ? t('empty.viewSuggestions') : t('suggested.ask')}
        </Button>
      );
    // A Bot's narrow panel says it in one quiet line; the Tasks page has room for the full empty state.
    body = compact ? (
      <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
        <p className="text-muted-foreground text-sm text-pretty">{tab === 'scheduled' ? t('emptyScheduled.description') : t('empty.description')}</p>
        {emptyAction}
      </div>
    ) : (
      <EmptyState
        size="sm"
        className="py-12"
        title={tab === 'scheduled' ? t('emptyScheduled.title') : t('empty.title')}
        description={tab === 'scheduled' ? t('emptyScheduled.description') : t('empty.description')}
        action={emptyAction}
      />
    );
  } else if (tab === 'scheduled') {
    // One list under a tab that already names it: no group header.
    body = <ul className="px-1.5 pb-6">{groups.flatMap((group) => group.tasks).map(renderRow)}</ul>;
  } else {
    body = (
      <div className="flex flex-col gap-5 pb-6">
        {/* Only finished work: say that nothing is open, above the folded Done group. */}
        {compact && tab === 'all' && groups.every((group) => group.id === 'done') ? (
          <p className="text-muted-foreground pt-1 pl-12.5 text-sm">{t('empty.nothingOpen')}</p>
        ) : null}
        {groups.map((group) => (
          <TaskGroupSection key={group.id} group={group} open={!folded.has(group.id)} onToggle={() => onToggle(group.id)} renderRow={renderRow} nested={compact} />
        ))}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* One 29px row: the filter tabs, then the Bot filter and (on Suggested) "Suggest tasks" at its end. */}
      <div className={cn('flex shrink-0 items-center gap-2 px-3', compact ? 'pb-2' : 'h-11')}>
        <Tabs value={tab} onValueChange={(next) => onTab(next as TasksTab)}>
          <TabsList type="secondary" size="sm" aria-label={t('tabsLabel')}>
            <TabsTrigger value="all" className="w-fit flex-none">
              {t('tabs.all')}
            </TabsTrigger>
            {/* No count on the tab: All lists the suggestions under their own header, with theirs. */}
            <TabsTrigger value="suggested" className="w-fit flex-none">
              {t('tabs.suggested')}
            </TabsTrigger>
            {remindersOn ? (
              <TabsTrigger value="scheduled" className="w-fit flex-none">
                {t('tabs.scheduled')}
              </TabsTrigger>
            ) : null}
          </TabsList>
        </Tabs>
        <div className="flex-1" />
        {/* The filter keeps the row's end on every tab. */}
        {tab === 'suggested' ? suggest : null}
        {filterShown && botFilter ? <BotFilter {...botFilter} /> : null}
      </div>
      {add ? <div className="shrink-0 px-3 pb-2">{add}</div> : null}
      <div data-task-rows className="min-h-0 flex-1 overflow-y-auto">
        {body}
      </div>
    </div>
  );
}

/** One group: a hairline header (caret, name, count) that folds it, then its rows. */
function TaskGroupSection({
  group,
  open,
  onToggle,
  renderRow,
  nested,
}: {
  group: TaskGroup;
  open: boolean;
  onToggle: () => void;
  renderRow: (task: BotTask) => ReactNode;
  /** In a Bot's panel, whose own heading is the level above. */
  nested: boolean;
}) {
  const t = useTranslations('botTasks.groups');
  const id = `tasks-group-${group.id}`;
  const Heading = nested ? 'h3' : 'h2';
  return (
    <section aria-labelledby={id}>
      <Heading id={id} className="px-1.5">
        {/* A section label on the rows' outer edge: "Done · 3", then the caret that folds it. The count is quiet text, not a badge. */}
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="group/fold text-foreground hover:bg-hover focus-visible:ring-ring flex h-8 w-fit items-center gap-1.5 rounded-lg px-3 text-left text-sm outline-none transition-colors duration-(--duration-fast) select-none focus-visible:ring-2"
        >
          <span>{t(group.id)}</span>
          <span className="text-muted-foreground tabular-nums">
            <span aria-hidden>• </span>
            {group.tasks.length}
          </span>
          <CaretDownIcon
            aria-hidden
            className={cn(
              'text-muted-foreground group-hover/fold:text-foreground size-3 transition-[transform,color] duration-(--duration-fast) ease-out motion-reduce:transition-none',
              !open && '-rotate-90',
            )}
          />
        </button>
      </Heading>
      {open ? <ul className="px-1.5">{group.tasks.map(renderRow)}</ul> : null}
    </section>
  );
}

/** "All Bots ▾": the page lists one Bot's tasks (`?bot`). Shown once the person has two Bots. */
function BotFilter({ bots, value, onChange }: { bots: readonly BotFace[]; value: string | null; onChange: (botId: string | null) => void }) {
  const t = useTranslations('botTasks.filter');
  const picked = value ? bots.find((bot) => bot.bot_id === value) : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" aria-label={t('label')}>
          {picked ? <BotMarkTile bot={picked} size={14} tile={16} /> : null}
          <span className="max-w-32 truncate">{picked?.name ?? t('all')}</span>
          <CaretDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={value ?? ''} onValueChange={(next) => onChange(next || null)}>
          <DropdownMenuRadioItem value="">{t('all')}</DropdownMenuRadioItem>
          {bots.map((bot) => (
            <DropdownMenuRadioItem key={bot.bot_id} value={bot.bot_id}>
              <span className="flex min-w-0 items-center gap-2">
                <BotMarkTile bot={bot} size={14} tile={16} />
                <span className="truncate">{bot.name}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
