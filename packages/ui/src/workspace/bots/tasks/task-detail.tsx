'use client';

import { ApiError, type Bot, type BotTask, type BotTaskDetail, type BotTaskOutput } from '@kortix/sdk';
import { useBotTask, useBotTaskReply, useCreateSessionReminder, useFeatureFlag, useUpdateBotTask } from '@kortix/sdk/react';
import { ArrowCounterClockwiseIcon, ArrowUpIcon, CaretLeftIcon, CaretRightIcon, ChatCircleIcon, CheckIcon, DotsThreeIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { useFilePreviewStore } from '../../../internal/stores/file-preview-store';
import { uiRoutes } from '../../../lib/routes';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { ErrorState } from '../../../primitives/error-state';
import Hint from '../../../primitives/hint';
import { Input } from '../../../primitives/input';
import { InlineMeta, InlineMetaTime } from '../../../primitives/inline-meta';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '../../../primitives/input-group';
import { Kbd, KbdGroup } from '../../../primitives/kbd';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, successToast } from '../../../primitives/toast';
import { UiLink as Link } from '../../../providers/ui-provider';
import { useSteerSession } from '../../../session/agents/steer-session';
import type { AttachmentSubmission } from '../../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile } from '../../../session/composer/session-chat-input';
import { promptFileParts } from '../../../session/composer/uploaded-file-refs';
import { showFileTypeIcon } from '../../../session/tool/shared/show-helpers';
import { BotTaskSteps, shownSteps } from '../bot-task-steps';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import { HIT_STOP_MS } from './task-row';
import { differentFrom, MOD_KEY, remindPresets, TASK_TITLE_MAX, type RemindPreset } from './task-model';
import { TaskStatusGlyph, useTaskStatusWord, useTaskWhen } from './task-status';
import { TaskAsks, TaskThread } from './task-thread';

/** The pager of the split layout: "2 of 5" and the tasks before and after. */
export interface TaskPager {
  index: number;
  total: number;
  prevHref: string | null;
  nextHref: string | null;
}

export interface TaskDetailProps {
  projectId: string;
  taskId: string;
  layout: 'split' | 'stack';
  /** The Bot of a cross-Bot view (its mark and name in the meta line); null on one Bot's view. */
  bot: Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'> | null;
  pager: TaskPager | null;
  /** Stack: back to the list. */
  onBack?: () => void;
  /** The host's own controls at the end of the header (a panel's close button). */
  trailing?: ReactNode;
  /** Classes of the header row (the desktop title bar's row class in a panel). */
  headerClassName?: string;
  /** Show "Open in chat" (the Bot's chat). False inside a Bot's panel: the chat is already open beside it. */
  chatLink?: boolean;
  /** Mark as done (with its toast and its Undo); the view moves the selection. */
  onDone: (task: BotTask) => void;
  onArchive: (task: BotTask) => void;
  /** Start a suggestion (its plan shows here first). Absent: the detail offers no Start task. */
  onStart?: (task: BotTask) => void;
}

/**
 * One task, top to bottom: the header (back, the pager, ⋯, then ✓ or
 * Re-open in one slot), the title, a one-line summary while there is no
 * result yet, the meta line (status · updated · Bot · Open in chat), what
 * it waits on the person for, its files, its steps, its result and replies,
 * Mark as done while it is ready, and "Reply to task" at the bottom. The
 * work shows here: nothing links to the task's session page. Paints at once
 * from the list row (`useBotTask` placeholder), then the full read fills the
 * report and the files.
 */
export function TaskDetail({ projectId, taskId, layout, bot, pager, onBack, trailing, headerClassName, chatLink = true, onDone, onArchive, onStart }: TaskDetailProps) {
  const t = useTranslations('botTasks');
  const query = useBotTask(projectId, taskId);
  const task = query.data;

  if (!task) {
    if (query.isError) {
      const missing = query.error instanceof ApiError && query.error.status === 404;
      return (
        <DetailFrame
          header={
            <DetailHeader layout={layout} onBack={onBack} className={headerClassName}>
              {trailing}
            </DetailHeader>
          }
        >
          <ErrorState
            size="sm"
            className="py-16"
            title={missing ? t('detail.notFound') : t('detail.loadFailed')}
            description={missing ? t('detail.notFoundDescription') : t('loadFailedDescription')}
            action={
              missing ? undefined : (
                <Button variant="outline" onClick={() => void query.refetch()}>
                  {t('tryAgain')}
                </Button>
              )
            }
          />
        </DetailFrame>
      );
    }
    return <TaskDetailSkeleton layout={layout} onBack={onBack} trailing={trailing} headerClassName={headerClassName} />;
  }
  return (
    <LoadedDetail
      key={task.task_id}
      projectId={projectId}
      task={task}
      layout={layout}
      bot={bot}
      pager={pager}
      onBack={onBack}
      trailing={trailing}
      headerClassName={headerClassName}
      chatLink={chatLink}
      onDone={onDone}
      onArchive={onArchive}
      onStart={onStart}
    />
  );
}

function LoadedDetail({
  projectId,
  task,
  layout,
  bot,
  pager,
  onBack,
  trailing,
  headerClassName,
  chatLink,
  onDone,
  onArchive,
  onStart,
}: Omit<TaskDetailProps, 'taskId'> & { task: BotTaskDetail }) {
  const t = useTranslations('botTasks');
  const statusWord = useTaskStatusWord();
  const remindersOn = useFeatureFlag(projectId, 'reminders').enabled;
  const update = useUpdateBotTask(projectId);
  const [renaming, setRenaming] = useState(false);
  const [checking, setChecking] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const closed = task.state === 'done' || task.state === 'archived';
  // A suggestion has not started: the detail shows its plan and Start task, not Mark as done or a reply.
  const suggestion = task.state === 'suggested';
  const ready = task.status === 'ready_for_review';
  const live = task.status === 'working' || task.status === 'needs_you';
  const runStatus = live ? 'running' : task.status === 'failed' ? 'failed' : 'done';
  const steps = shownSteps({ status: runStatus, steps: task.steps });
  // Said once: the result below opens with the same sentence, and a brief often repeats the title.
  // A suggestion says its whole why: it is all the person reads before Start.
  const summary = task.report ? null : differentFrom(task.title, suggestion ? (task.brief || task.summary) : (task.summary ?? firstSentence(task.brief)));
  const chatHref = chatLink ? (uiRoutes().bots?.(projectId, task.bot_id) ?? null) : null;

  const markDone = () => {
    if (closed || checking) return;
    setChecking(true);
    timer.current = setTimeout(() => {
      setChecking(false);
      onDone(task);
    }, HIT_STOP_MS);
  };
  const reopen = () =>
    update.mutate(
      { taskId: task.task_id, input: { state: 'started' } },
      { onError: () => errorToast(t('toast.reopenFailed'), { actions: [{ label: t('toast.retry'), onClick: reopen }] }) },
    );
  const rename = (title: string) => {
    setRenaming(false);
    const next = title.replace(/\s+/g, ' ').trim().slice(0, TASK_TITLE_MAX);
    if (!next || next === task.title) return;
    update.mutate(
      { taskId: task.task_id, input: { title: next } },
      { onError: () => errorToast(t('toast.renameFailed'), { actions: [{ label: t('toast.retry'), onClick: () => rename(next) }] }) },
    );
  };

  // ⌘⏎ (Ctrl+⏎) from the page: the view calls Mark as done through the ✓ button's handler.
  useEffect(() => {
    const onKey = (event: Event) => {
      if ((event as CustomEvent<string>).detail === task.task_id) markDone();
    };
    window.addEventListener('kortix:task-mark-done', onKey);
    return () => window.removeEventListener('kortix:task-mark-done', onKey);
  });

  const header = (
    <DetailHeader layout={layout} onBack={onBack} className={headerClassName}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t('detail.more')}>
            <DotsThreeIcon weight="bold" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setRenaming(true)}>{t('detail.rename')}</DropdownMenuItem>
          {remindersOn && task.session_id && !closed && !suggestion ? <RemindMe projectId={projectId} sessionId={task.session_id} title={task.title} /> : null}
          {task.state !== 'archived' ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => onArchive(task)}>{t('detail.archive')}</DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* One slot: Mark as done while the task is open, Re-open once it is closed. A suggestion has neither. */}
      {suggestion ? null : closed ? (
        <Hint side="bottom" label={t('detail.reopen')}>
          <Button variant="ghost" size="icon" aria-label={t('detail.reopen')} onClick={reopen}>
            <ArrowCounterClockwiseIcon />
          </Button>
        </Hint>
      ) : (
        <Hint
          side="bottom"
          label={
            <span className="flex items-center gap-2">
              {t('detail.markDone')}
              <KbdGroup>
                <Kbd>{MOD_KEY}</Kbd>
                <Kbd>↵</Kbd>
              </KbdGroup>
            </span>
          }
        >
          <Button variant="ghost" size="icon" aria-label={t('detail.markDone')} aria-keyshortcuts="Meta+Enter Control+Enter" onClick={markDone}>
            <CheckIcon weight={checking ? 'bold' : 'regular'} className={cn(checking && 'text-kortix-green')} />
          </Button>
        </Hint>
      )}
      {/* The pager last: "2 of 5", then back and forward, where the eye ends the row. */}
      {layout === 'split' && pager && pager.total > 1 && pager.index > 0 ? (
        <span className="text-muted-foreground px-2 text-xs tabular-nums">{t('detail.pager', { index: pager.index, total: pager.total })}</span>
      ) : null}
      {layout === 'split' && pager && pager.total > 1 ? (
        <ButtonGroup>
          <PagerButton href={pager.prevHref} label={t('detail.prev')} keys={['K']}>
            <CaretLeftIcon />
          </PagerButton>
          <PagerButton href={pager.nextHref} label={t('detail.next')} keys={['J']}>
            <CaretRightIcon />
          </PagerButton>
        </ButtonGroup>
      ) : null}
      {trailing}
    </DetailHeader>
  );

  return (
    // A done task keeps "Reply to task": a reply re-opens it. An archived one takes none.
    <DetailFrame header={header} footer={task.state === 'archived' || suggestion ? null : <TaskReply projectId={projectId} task={task} />}>
      <div className="flex flex-col gap-2">
        {renaming ? (
          <Input
            autoFocus
            defaultValue={task.title}
            maxLength={TASK_TITLE_MAX}
            aria-label={t('detail.renameLabel')}
            onBlur={(event) => rename(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') rename(event.currentTarget.value);
              if (event.key === 'Escape') {
                event.stopPropagation();
                setRenaming(false);
              }
            }}
          />
        ) : (
          <h2 className="text-foreground text-xl font-medium text-balance">{task.title}</h2>
        )}
        {summary ? <p className="text-foreground text-sm text-pretty">{summary}</p> : null}
        <InlineMeta>
          <span className="flex items-center gap-1.5">
            <TaskStatusGlyph task={task} className="size-3.5 [&_svg]:size-3.5" />
            <span className="text-foreground">{task.status === 'scheduled' && task.next_at ? <ScheduledWord task={task} /> : statusWord(task.status)}</span>
          </span>
          <InlineMetaTime date={task.updated_at}>
            <UpdatedAgo at={task.updated_at} />
          </InlineMetaTime>
          {bot ? (
            <span className="flex items-center gap-1.5">
              <BotMarkTile bot={bot} size={14} tile={16} />
              <span className="truncate">{bot.name}</span>
            </span>
          ) : null}
          {chatHref ? (
            <Link href={chatHref} className="hover:text-foreground focus-visible:ring-ring flex items-center gap-1 rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2">
              <ChatCircleIcon aria-hidden className="size-3.5" />
              {t('detail.openInChat')}
            </Link>
          ) : null}
        </InlineMeta>
      </div>
      {task.session_id && (task.status === 'needs_you' || task.open_ask_ids.length > 0) ? <TaskAsks projectId={projectId} sessionId={task.session_id} /> : null}
      {task.outputs.length > 0 && task.session_id ? <TaskOutputs projectId={projectId} sessionId={task.session_id} outputs={task.outputs} /> : null}
      <BotTaskSteps steps={steps} fold planning={task.status === 'working'} />
      <TaskThread projectId={projectId} task={task} live={live} />
      {suggestion && onStart ? (
        <div>
          <Button onClick={() => onStart(task)}>{t('detail.startTask')}</Button>
        </div>
      ) : null}
      {ready ? (
        <div>
          <Button variant="outline" onClick={markDone} aria-keyshortcuts="Meta+Enter Control+Enter">
            <CheckIcon weight={checking ? 'bold' : 'regular'} />
            {t('detail.markDone')}
          </Button>
        </div>
      ) : null}
    </DetailFrame>
  );
}

/** "Scheduled · 4:06 PM": the absolute time, so a wrong time is caught at a glance. */
function ScheduledWord({ task }: { task: Pick<BotTask, 'next_at' | 'status'> }) {
  const statusWord = useTaskStatusWord();
  const when = useTaskWhen();
  return (
    <span className="tabular-nums">
      {statusWord(task.status)} · {when(task.next_at)}
    </span>
  );
}

const updatedRtfFormatters = new Map<string, Intl.RelativeTimeFormat>();
function getUpdatedRtf(locale: string): Intl.RelativeTimeFormat {
  let formatter = updatedRtfFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    updatedRtfFormatters.set(locale, formatter);
  }
  return formatter;
}

/** "Updated 9m ago", in the locale's words, moving once a minute. */
function UpdatedAgo({ at }: { at: string }) {
  const t = useTranslations('botTasks.detail');
  const locale = useLocale();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const minutes = Math.round((Date.parse(at) - now) / 60_000);
  const rtf = getUpdatedRtf(locale);
  const ago =
    Math.abs(minutes) < 60
      ? rtf.format(Math.min(0, minutes), 'minute')
      : Math.abs(minutes) < 1440
        ? rtf.format(Math.round(minutes / 60), 'hour')
        : rtf.format(Math.round(minutes / 1440), 'day');
  return <span className="tabular-nums">{t('updated', { time: ago })}</span>;
}

/** "Remind me ›": three presets on the task session, each with its absolute time on the right. */
function RemindMe({ projectId, sessionId, title }: { projectId: string; sessionId: string; title: string }) {
  const t = useTranslations('botTasks.detail');
  const tNotice = useTranslations('botTasks.toast');
  const locale = useLocale();
  const when = useTaskWhen();
  const remind = useCreateSessionReminder(projectId, sessionId);
  const presets = remindPresets(new Date());
  const clock = (preset: RemindPreset) =>
    new Intl.DateTimeFormat(locale, preset.id === 'tomorrow' ? { weekday: 'short', hour: 'numeric', minute: '2-digit' } : { hour: 'numeric', minute: '2-digit' }).format(preset.at);
  const pick = (preset: RemindPreset) =>
    remind.mutate(
      { prompt: t('remindPrompt', { title }), at: preset.at.toISOString() },
      {
        onSuccess: () => successToast(tNotice('reminderSet', { time: when(preset.at.toISOString()) })),
        onError: () => errorToast(tNotice('reminderFailed'), { actions: [{ label: tNotice('retry'), onClick: () => pick(preset) }] }),
      },
    );
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{t('remindMe')}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {presets.map((preset) => (
          <DropdownMenuItem key={preset.id} onSelect={() => pick(preset)}>
            {t(`remind.${preset.id}`)}
            <DropdownMenuShortcut className="tabular-nums">{clock(preset)}</DropdownMenuShortcut>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The files the task delivered: a card each, the type's glyph, the name and the file; a click opens the preview. */
function TaskOutputs({ projectId, sessionId, outputs }: { projectId: string; sessionId: string; outputs: readonly BotTaskOutput[] }) {
  const t = useTranslations('botTasks.detail');
  const open = (path: string) => useFilePreviewStore.getState().openPreview(path, undefined, undefined, { projectId, sessionId });
  return (
    <ul aria-label={t('outputs')} className="flex flex-wrap gap-2">
      {outputs.map((output) => {
        const name = output.path.replace(/\/+$/, '').split('/').pop() || output.path;
        return (
          <li key={output.path} className="max-w-60 min-w-0">
            <button
              type="button"
              onClick={() => open(output.path)}
              title={output.path}
              className="border-border hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
            >
              <span className="text-muted-foreground flex size-4 shrink-0 items-center justify-center">{showFileTypeIcon(output.kind, output.path, 'size-4')}</span>
              <span className="text-foreground min-w-0 flex-1 truncate text-sm">{name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * "Reply to task": the chat's own composer (`SessionChatInput`, the Bot chat's
 * one-row card), with the session-only chrome off. Text goes through the task
 * route: the bubble shows at once and the task turns Working, and a reply
 * re-opens a finished task. Files go to the task's session the way the Bot
 * chat sends them. Enter sends, Shift+Enter starts a new line.
 */
function TaskReply({ projectId, task }: { projectId: string; task: BotTaskDetail }) {
  const t = useTranslations('botTasks');
  const reply = useBotTaskReply(projectId, task.task_id);
  const steer = useSteerSession(projectId);
  const sessionId = task.session_id;
  const draftScope = useMemo(() => (sessionId ? { kind: 'session' as const, sessionId } : null), [sessionId]);
  const send = async (text: string, files?: AttachedFile[], _mentions?: unknown, attachments?: AttachmentSubmission) => {
    const message = text.trim();
    if (!sessionId || (!message && !files?.length)) return;
    try {
      if (files?.length) {
        const parts = promptFileParts(files, attachments ? await attachments.whenReady() : []);
        await steer.mutateAsync({ sessionId, text: message, files: parts });
      } else {
        await reply.mutateAsync({ text: message });
      }
      attachments?.release();
    } catch (error) {
      errorToast(t('toast.replyFailed'));
      // The composer gives the draft back.
      throw error;
    }
  };
  return (
    <SessionChatInput
      inline
      cardClassName="data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full"
      projectId={projectId}
      sessionId={sessionId ?? undefined}
      draftScope={draftScope}
      hideAgentPicker
      hideModelPicker
      hideContextMeter
      disabled={!sessionId}
      underbarPlacement="inline"
      parentClassName="max-w-none px-0"
      placeholder={sessionId ? t('detail.reply') : t('detail.starting')}
      hint={sessionId ? t('detail.reply') : t('detail.starting')}
      isSending={reply.isPending || steer.isPending}
      onSend={send}
    />
  );
}

/** The detail's header row: back on the left in the stack layout, the controls on the right. No rule: the content fades out under it. */
function DetailHeader({ layout, onBack, className, children }: { layout: 'split' | 'stack'; onBack?: () => void; className?: string; children?: ReactNode }) {
  const t = useTranslations('botTasks.detail');
  return (
    <div className={cn('relative flex h-11 shrink-0 items-center gap-1 px-2', className)}>
      {layout === 'stack' && onBack ? (
        <Hint side="bottom" label={t('back')}>
          <Button variant="ghost" size="icon" aria-label={t('back')} onClick={onBack}>
            <CaretLeftIcon />
          </Button>
        </Hint>
      ) : null}
      <div className="flex-1" />
      {children}
    </div>
  );
}

/** The detail's column: the header, one scroller with the content at a readable measure, and the composer under it. */
function DetailFrame({ header, children, footer }: { header: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      {header}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* The top fade: clear where the title rests (the column's top padding), so the content dissolves under the header. */}
        <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-linear-to-b to-transparent" />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 pt-6 pb-10 sm:px-8">{children}</div>
        </div>
      </div>
      {footer ? <div className="mx-auto w-full max-w-3xl shrink-0 px-5 pb-4 sm:px-8">{footer}</div> : null}
    </section>
  );
}

function PagerButton({ href, label, keys, children }: { href: string | null; label: string; keys: string[]; children: ReactNode }) {
  const hint = (
    <span className="flex items-center gap-2">
      {label}
      <KbdGroup>
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
      </KbdGroup>
    </span>
  );
  if (!href) {
    return (
      <Button variant="ghost" size="icon" aria-label={label} disabled>
        {children}
      </Button>
    );
  }
  return (
    <Hint side="bottom" label={hint}>
      <Button asChild variant="ghost" size="icon" aria-label={label}>
        <Link href={href} prefetch={false}>
          {children}
        </Link>
      </Button>
    </Hint>
  );
}

/** The detail while it loads, in the loaded layout: the header, the title, two lines, the meta line and three steps. */
export function TaskDetailSkeleton({
  layout,
  onBack,
  trailing,
  headerClassName,
}: {
  layout: 'split' | 'stack';
  onBack?: () => void;
  trailing?: ReactNode;
  headerClassName?: string;
}) {
  return (
    <DetailFrame
      header={
        <DetailHeader layout={layout} onBack={onBack} className={headerClassName}>
          {trailing}
        </DetailHeader>
      }
    >
      <div aria-hidden className="flex flex-col gap-2.5">
        <Skeleton className="py-0 h-4 rounded-full w-3/5" />
        <Skeleton className="py-0 h-3 rounded-full w-4/5" />
        <Skeleton className="py-0 h-2.5 rounded-full w-2/5" />
      </div>
      <div aria-hidden className="flex flex-col gap-3 pt-2">
        {['w-1/2', 'w-2/3', 'w-2/5'].map((width) => (
          <div key={width} className="flex items-center gap-2.5">
            <Skeleton className="py-0 size-4 rounded-full" />
            <Skeleton className={cn('h-3 rounded-full py-0', width)} />
          </div>
        ))}
      </div>
    </DetailFrame>
  );
}

/** The brief's first sentence: the summary of a task that has no report yet. Pure. */
export function firstSentence(text: string | null | undefined): string | null {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const end = flat.search(/[.!?](\s|$)/);
  return end > 0 ? flat.slice(0, end + 1) : flat;
}
