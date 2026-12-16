'use client';

import {
  ApiError,
  uploadDriveFile,
  type Bot,
  type BotChat,
  type BotChatWorker,
  type BotMessage,
  type BotRun,
  type NeedsYouItem,
} from '@kortix/sdk';
import {
  classifySendError,
  projectDriveQueryOptions,
  useBotMessages,
  useBotRuns,
  useFeatureFlag,
  useNeedsYou,
  useSendBotMessage,
  useSession,
  type BotMessageDraft,
  type BotMessagesView,
  type KortixSendError,
} from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { ProjectScope } from '../../internal/project-scope';
import { randomUUID } from '../../internal/lib/utils/random-uuid';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewerId } from '../../providers/ui-provider';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { markdownToPlainText } from '../spaces/space-timeline';
import { focusBotComposer, ReplyComposer, type BotReplyTarget } from './bot-composer';
import { BotChatSkeleton } from './bot-chat-skeleton';
import { BotModelSwitcher } from './bot-model-switcher';
import { useLoadReveal } from '../../primitives/load-reveal';
import {
  COLUMN,
  ClosedComposer,
  EarlierButton,
  ScrollButton,
  useConversationScroll,
  useEnteringKeys,
  useMarkReadWhenSeen,
  useUnreadMarker,
} from './bot-conversation';
import { dmKey } from './bot-conversation-dm';
import { BotConversationEmpty } from './bot-conversation-empty';
import { conversationRows, parseReply, postWords, replyExcerpt, showSender, withReply, type ConversationItem } from './bot-conversation-items';
import { RowView, UnreadLine } from './bot-conversation-rows';
import { anyThreadWaits, chatTimeline, runningRoots } from './bot-conversation-threads';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { BotAsks, useBotAsk } from './bot-asks';
import { BotEarlierSessions } from './bot-earlier-sessions';
import { AGENT_MOUNT, boxPathOf, ME_MOUNT, uploadFolderOf } from './bot-file-paths';
import { needsYouHref } from './bot-needs-you-section';

/** How often the chat (its workers) re-reads while something works or waits (ms). */
const LIVE_CHAT_MS = 5_000;
const NO_RUNS: BotRun[] = [];

/** A person's post to the chat; its `message_id` comes with the send. */
type ThreadedDraft = Omit<BotMessageDraft, 'message_id'>;

/** A send that the server refused: drawn as "Not sent" with Retry, which sends the same draft (the same `message_id`). */
interface FailedSend {
  key: string;
  draft: ThreadedDraft & { message_id: string };
  at: string;
  error: KortixSendError | null;
  /** The refusal in words, drawn under "Not sent" with no error row (the Agent's thread limit). */
  note?: string;
}

/** The chat's sends: post, send again, and what did not send. */
interface ThreadedSend {
  post: (draft: ThreadedDraft) => void;
  resend: (item: ConversationItem) => void;
  failures: readonly FailedSend[];
}

/**
 * The person's sends of a threaded chat (`useSendBotMessage`): each one gets
 * its `message_id` here and joins the chat at once (the hook's optimistic
 * row), which reads as "working" until the Agent answers (`threadWaits`). A
 * refusal keeps a "Not sent" row with Retry, which sends the same draft
 * again. The thread limit (`429 bot_thread_limit`) says so in that row and
 * nowhere else: no toast, no error card.
 */
function useThreadedSend(projectId: string, bot: Bot, stored: readonly BotMessage[]): ThreadedSend {
  const t = useTranslations('botPage.chat');
  const { mutateAsync } = useSendBotMessage(projectId, bot.bot_id);
  // What "Not sent" says for the thread limit.
  const limitNote = t('threadLimit', { name: bot.name });
  const [failed, setFailed] = useState<FailedSend[]>([]);
  const deliver = useCallback(
    (draft: ThreadedDraft & { message_id: string }) => {
      mutateAsync(draft).catch((error: unknown) => {
        const limit = error instanceof ApiError && error.code === 'bot_thread_limit';
        const entry: FailedSend = limit
          ? { key: `unsent:${draft.message_id}`, draft, at: new Date().toISOString(), error: null, note: limitNote }
          : { key: `unsent:${draft.message_id}`, draft, at: new Date().toISOString(), error: classifySendError(error) };
        setFailed((list) => [...list.filter((f) => f.draft.message_id !== draft.message_id), entry]);
      });
    },
    [mutateAsync, limitNote],
  );
  const post = useCallback((draft: ThreadedDraft) => deliver({ ...draft, message_id: randomUUID() }), [deliver]);
  const resend = useCallback(
    (item: ConversationItem) => {
      const entry = failed.find((f) => f.key === item.key);
      if (!entry) return;
      setFailed((list) => list.filter((f) => f.key !== item.key));
      deliver(entry.draft);
    },
    [failed, deliver],
  );
  // A send whose answer was lost can still have landed: its stored row wins over "Not sent".
  const ids = useMemo(() => new Set(stored.map((message) => message.message_id)), [stored]);
  const failures = useMemo(() => failed.filter((entry) => !ids.has(entry.draft.message_id)), [failed, ids]);
  return useMemo(() => ({ post, resend, failures }), [post, resend, failures]);
}

/** The message a send answers, and the thread it belongs to: the send goes to the worker of that thread. */
interface ThreadReplyTarget extends BotReplyTarget {
  rootId: string;
}

/** A message's first line, to name what the Agent waits on. */
function firstLine(text: string): string {
  return parseReply(text).text.trim().split('\n')[0]?.trim() ?? '';
}

/** A failed send as a person row. */
function failedItem(entry: FailedSend, viewerId: string | undefined): ConversationItem {
  return {
    kind: 'person',
    key: entry.key,
    text: entry.draft.text,
    at: entry.at,
    sender: viewerId ? { id: viewerId, name: '' } : null,
    unsent: entry.error,
    ...(entry.note ? { unsentNote: entry.note } : {}),
  };
}

/**
 * Now, in ms, read every 5 s while `active` (a worker runs, or a message
 * waits): a message's "working" ends `PENDING_WORK_MS` after it. A clock
 * stopped behind a newer message only keeps it working longer, never less,
 * and that turns the clock back on.
 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * Run `refetch` once when a worker stops running: its last reply may land
 * after the last read. `running`: the running workers' session ids, joined
 * with commas.
 */
function useRefetchWhenDone(running: string, refetch: () => unknown) {
  const before = useRef(running);
  useEffect(() => {
    const now = new Set(running.split(','));
    const ended = before.current.split(',').some((id) => id !== '' && !now.has(id));
    before.current = running;
    if (ended) void refetch();
  }, [running, refetch]);
}

/** Re-run `refetch` every `ms` while `active`. The callback is held in a ref: a re-render never restarts the interval. */
function usePoll(refetch: () => unknown, active: boolean, ms: number) {
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  }, [refetch]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void latest.current(), ms);
    return () => clearInterval(timer);
  }, [active, ms]);
}

/** How long after an answer lands the chat reads its workers a second time: the run settles just after the post (ms). */
const SETTLE_REREAD_MS = 1_500;

/**
 * Read the chat's workers at once when the Agent answers a thread whose
 * worker still runs: the run settles right after its answer posts, and the
 * header's "Working" must not wait for the next poll. Once now, and once
 * `SETTLE_REREAD_MS` later for a settle that lands after the first read.
 */
function useRefetchWhenAnswered(messages: readonly BotMessage[], workers: readonly BotChatWorker[] | null | undefined, refetch: () => unknown) {
  const answered = useMemo(() => {
    const running = runningRoots(workers ?? undefined);
    if (running.size === 0) return '';
    const newest = new Map<string, BotMessage>();
    for (const message of messages) {
      const root = message.thread_root_id ?? message.message_id;
      if (running.has(root)) newest.set(root, message);
    }
    return [...newest.values()]
      .filter((message) => message.author === 'agent')
      .map((message) => message.message_id)
      .sort()
      .join(',');
  }, [messages, workers]);
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  }, [refetch]);
  useEffect(() => {
    if (!answered) return;
    void latest.current();
    const timer = setTimeout(() => void latest.current(), SETTLE_REREAD_MS);
    return () => clearTimeout(timer);
  }, [answered]);
}

/** What the conversation reads of an Agent's chat. */
interface ThreadedSource {
  /** Keys the main composer's draft: `agent-chat:<bot_id>`. */
  scope: string;
  /** The conversation's workers, running first. */
  workers: readonly BotChatWorker[] | undefined;
  /** The threads with no worker yet (`BotChat.waiting_thread_root_ids`). */
  waitingRoots?: readonly string[];
  /** People who write here: more than one draws other people's runs on the left. */
  memberCount: number;
  /** The viewer may post. */
  canPost: boolean;
  /** The main composer's placeholder. */
  placeholder: string;
  /** The Agent's name: whom a reply answers. */
  agentName: string;
  /** The Agent whose Scheduled list a reminder chip reads. */
  botId: string;
  /** The Agent whose read state the chat marks once its newest answer is on screen. */
  readBot: Pick<Bot, 'bot_id' | 'unread'>;
  /** The sessions the Agent started that run now, newest first. The newest is the working row when no thread works. */
  background?: readonly BotRun[];
  /** The conversation's top; `empty`: nothing follows it yet. */
  intro: (empty: boolean) => ReactNode;
  /** Sessions from before threads: their logs read above the first stored message. */
  history: readonly string[];
  /** The composer of the chat. */
  composer: (props: ThreadComposerProps) => ReactNode;
}

/** What the conversation hands its composer. */
interface ThreadComposerProps {
  scope: string;
  placeholder: string;
  disabled: boolean;
  history: readonly string[];
  onSend: (text: string, files: { path: string }[]) => void;
}

/**
 * The threaded Agent chat (`BotChat.workers` present): the stored messages,
 * with no session mounted for the chat. The main column is one conversation
 * (`chatTimeline`): every message and every post as it lands, then what the
 * Agent works on now. Messages form threads, each with its own worker, which
 * the person never sees as one: Reply on a message puts it over
 * the composer, and that send goes to the same worker. A send with no reply
 * continues the chat's last thread when that thread can take it, else starts
 * new work (`continue_thread`): the server says which in the stored message.
 * `layout` draws the page around it (`BotLayout`).
 */
export function BotThreadedChat({
  projectId,
  bot,
  chat,
  confirmed,
  refetchChat,
  linkedThreadId,
  onThreadShown,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: BotChat;
  /** This mount's chat read has answered: sends are allowed. */
  confirmed: boolean;
  refetchChat: () => unknown;
  /** The thread a link or a notification names (`?thread=<root>`): the chat scrolls to its newest message once. */
  linkedThreadId: string | null;
  /** The linked thread is on screen (or is not in this chat): the link is done. */
  onThreadShown: () => void;
  /** The page around the chat. */
  layout: (main: ReactNode) => ReactNode;
}) {
  const t = useTranslations('botPage');
  const workers = useMemo(() => chat.workers ?? [], [chat.workers]);
  const runningIds = workers
    .filter((worker) => worker.status === 'running')
    .map((worker) => worker.session_id)
    .join(',');
  const running = runningIds !== '';
  const workerIds = useMemo(() => workers.map((worker) => worker.session_id), [workers]);
  const [clockOn, setClockOn] = useState(false);
  const now = useNow(clockOn);
  const dm = useBotMessages(projectId, bot.bot_id, { sessionIds: workerIds, live: clockOn });
  // A person's message with no answer yet waits, after a reload too: keep reading until the Agent answers.
  const waiting = useMemo(() => anyThreadWaits(dm.messages, now), [dm.messages, now]);
  // A thread can wait longer than a message reads as waiting: the server's line keeps the chat reading.
  const busy = running || waiting || (chat.waiting_thread_root_ids?.length ?? 0) > 0;
  // The clock and the live read follow `busy`, which needs the messages they read: set during render, as React allows.
  if (busy !== clockOn) setClockOn(busy);
  // The chat's workers say which thread works: read them again while one runs, or a message waits for one.
  usePoll(refetchChat, busy, LIVE_CHAT_MS);
  // The chat and the messages poll apart: a worker that ends after the last message read gets one more read.
  useRefetchWhenDone(runningIds, dm.refetch);
  // And the other way: an answer that lands while its worker still reads as running re-reads the workers.
  useRefetchWhenAnswered(dm.messages, chat.workers, refetchChat);
  // The workers' sessions are this page's: their turn ends must not toast "Turn finished" over the chat.
  useWorkersOnScreen(workerIds);
  const send = useThreadedSend(projectId, bot, dm.messages);
  const asks = useThreadAsks(projectId, bot.bot_id, chat.workers);
  const mountSession = chat.session_id || workerIds[0] || null;
  // The Agent's folder is mounted only while its Drive folder is on.
  const agentFolder = bot.drive_enabled === false ? null : (bot.drive_path ?? null);
  const viewerId = useUiViewerId();
  const queryClient = useQueryClient();
  // A 1:1 has two folders, the viewer's and the Agent's: a file in them opens before any session starts.
  const knownMounts = useCallback(async () => {
    const drive = await queryClient.fetchQuery(projectDriveQueryOptions(projectId, viewerId));
    const mount = (mountPath: string, subdir: string | null) => (subdir ? [{ driveId: drive.driveId, mountPath, subdir }] : []);
    return [...mount(ME_MOUNT, drive.personalFolder), ...mount(AGENT_MOUNT, agentFolder)];
  }, [queryClient, projectId, viewerId, agentFolder]);
  const history = useMemo(() => {
    const own = new Set(workers.map((worker) => worker.session_id));
    // The chat's session from before threads still holds its history: it reads as the newest older session.
    return [...new Set([...(chat.session_id && !own.has(chat.session_id) ? [chat.session_id] : []), ...chat.previous_session_ids])];
  }, [workers, chat.session_id, chat.previous_session_ids]);
  // The runs the header and the sidebar read already: no second request. `live`: the first session a worker starts shows while it works.
  const { data: runs, refetch: refetchRuns } = useBotRuns(projectId, bot.bot_id, { live: busy });
  useRefetchWhenDone(runningIds, refetchRuns);
  const background = useMemo(() => (runs ?? NO_RUNS).filter((run) => run.trigger === 'child' && run.status === 'running'), [runs]);
  const source = useMemo<ThreadedSource>(
    () => ({
      scope: `agent-chat:${bot.bot_id}`,
      workers: chat.workers ?? undefined,
      waitingRoots: chat.waiting_thread_root_ids,
      memberCount: chat.member_count,
      canPost: bot.access.use,
      placeholder: t('chat.placeholder', { name: bot.name }),
      agentName: bot.name,
      botId: bot.bot_id,
      readBot: bot,
      intro: () => <BotConversationEmpty bot={bot} />,
      background,
      history,
      composer: (props) => (
        <>
          {/* Outside the card, over its plus: the model is the Agent's, not a part of one message. */}
          <div className="flex min-w-0 pb-1">
            <BotModelSwitcher projectId={projectId} bot={bot} />
          </div>
          <AgentMessageComposer projectId={projectId} agentFolder={agentFolder} {...props} />
        </>
      ),
    }),
    [bot, chat.workers, chat.waiting_thread_root_ids, chat.member_count, t, history, projectId, agentFolder, background],
  );

  const main = (
    <ThreadedConversation
      projectId={projectId}
      source={source}
      dm={dm}
      send={send}
      confirmed={confirmed}
      linkedThreadId={linkedThreadId}
      onThreadShown={onThreadShown}
      now={now}
      asks={asks}
    />
  );
  return (
    // No session: a reply's "Remind me" has no chat session to set a reminder on, so it does not show.
    <ProjectScope projectId={projectId}>
      <SessionDriveFilesScope projectId={projectId} sessionId={mountSession} knownMounts={knownMounts} />
      {layout(main)}
    </ProjectScope>
  );
}

/** The workers' sessions are on screen: their turn ends do not toast "Turn finished" over the chat. */
function useWorkersOnScreen(workerIds: readonly string[]) {
  const workerKey = workerIds.join(',');
  useEffect(() => {
    const offs = workerKey.split(',').filter(Boolean).map((id) => markSessionOnScreen(id));
    return () => offs.forEach((off) => off());
  }, [workerKey]);
}

/**
 * The main column: the whole conversation (`chatTimeline`), then the composer,
 * which posts a reply when Reply set one, else a message that continues the
 * chat's last thread when it can.
 */
function ThreadedConversation({
  projectId,
  source,
  dm,
  send,
  confirmed,
  linkedThreadId,
  onThreadShown,
  now,
  asks,
}: {
  projectId: string;
  source: ThreadedSource;
  dm: BotMessagesView;
  send: ThreadedSend;
  confirmed: boolean;
  linkedThreadId: string | null;
  onThreadShown: () => void;
  /** The chat's clock (`useNow`): it moves while something works or waits. */
  now: number;
  /** What waits on the person (`useThreadAsks`). */
  asks: ThreadAsksState;
}) {
  const t = useTranslations('botPage');
  const viewerId = useUiViewerId();
  const memberCount = source.memberCount;
  const shared = memberCount > 1;
  const canChat = source.canPost;
  const senderName = useCallback(
    (item: ConversationItem) => (item.kind === 'person' && showSender(item, viewerId, memberCount) ? item.sender?.name || null : null),
    [viewerId, memberCount],
  );
  const workers = source.workers;
  const { failures, post, resend } = send;
  const { background, waitingRoots } = source;
  const shown = useMemo<ConversationItem[]>(() => {
    const items = chatTimeline({ messages: dm.messages, workers, waitingRoots, now, background });
    const working = (item: ConversationItem) => item.kind === 'working';
    // What works now stays last, under a message that did not send.
    return [...items.filter((item) => !working(item)), ...failures.map((entry) => failedItem(entry, viewerId)), ...items.filter(working)];
  }, [dm.messages, workers, now, failures, viewerId, background, waitingRoots]);
  // What the reader can miss: a working row is no message.
  const posted = useMemo(() => shown.filter((item) => item.kind !== 'working'), [shown]);
  const rows = useMemo(() => conversationRows(shown, viewerId, shared), [shown, viewerId, shared]);

  const { scrollRef, contentRef, onScroll, unseen, far, away, atEnd, follow, jump, keepPlace, reveal } = useConversationScroll(posted, posted.length !== shown.length);
  const loaded = !dm.isLoading;
  const loadReveal = useLoadReveal(dm.isLoading);
  const enter = useEnteringKeys(shown, loaded);
  const unread = useUnreadMarker(posted, loaded, atEnd);
  // Read once the newest Agent message, in any thread, is on screen.
  const lastReplyKey = newestAgentKey(dm.messages);
  const markSeen = useMarkReadWhenSeen(projectId, source.readBot, lastReplyKey, loaded, atEnd);
  const onScrollAndSee = useCallback(() => {
    onScroll();
    markSeen();
  }, [onScroll, markSeen]);

  const messages = dm.messages;
  const mainRef = useRef<HTMLDivElement>(null);
  // Scroll to a message of the chat, and mark where the eye lands.
  const showMessage = useCallback(
    (messageId: string) => {
      const node = mainRef.current?.querySelector<HTMLElement>(`[data-item-key="${CSS.escape(dmKey(messageId))}"]`);
      if (!node) return undefined;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) node.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 300, easing: 'ease-out' });
      return reveal(node);
    },
    [reveal],
  );

  // The message the next send answers: Reply sets it, the composer's chip clears it, a send takes it along.
  const [replyTo, setReplyTo] = useState<ThreadReplyTarget | null>(null);
  const agentName = source.agentName;
  const startReply = useCallback(
    (item: ConversationItem) => {
      if ((item.kind !== 'bot' && item.kind !== 'person') || !item.key.startsWith('dm:')) return;
      const id = item.key.slice(3);
      const own = item.kind === 'bot' ? markdownToPlainText(postWords(item.text)) : parseReply(item.text).text;
      setReplyTo({
        key: item.key,
        rootId: messages.find((message) => message.message_id === id)?.thread_root_id ?? id,
        author: item.kind === 'bot' ? agentName : item.sender && item.sender.id !== viewerId ? item.sender.name : null,
        quote: replyExcerpt(own),
      });
      focusBotComposer();
    },
    [messages, agentName, viewerId],
  );
  const groupProps = useMemo(
    () => ({
      enter,
      workHref: '',
      sessionId: '',
      botId: source.botId,
      onReply: canChat ? startReply : undefined,
      senderName,
      onShowMessage: showMessage,
    }),
    [enter, source.botId, canChat, startReply, senderName, showMessage],
  );
  const resendIfAllowed = canChat && confirmed ? resend : undefined;

  const history = source.history;

  // A link to a thread (a notification): its newest message, read from the older pages when it is not here yet.
  const { hasOlder, isLoadingOlder, loadOlder } = dm;
  // Older pages read for the link on screen: a page that fails, or a thread of another chat, ends the search.
  const linkReads = useRef({ thread: '', pages: 0 });
  useEffect(() => {
    if (!linkedThreadId || !loaded) return;
    if (linkReads.current.thread !== linkedThreadId) linkReads.current = { thread: linkedThreadId, pages: 0 };
    const newest = messages.findLast((message) => message.message_id === linkedThreadId || message.thread_root_id === linkedThreadId);
    if (!newest && hasOlder && linkReads.current.pages < LINK_PAGES_MAX) {
      if (!isLoadingOlder) {
        linkReads.current.pages += 1;
        void loadOlder();
      }
      return;
    }
    // A post that only hands over files has its cards as the target; a hidden notice has none, so its thread's root stands in.
    if (newest && !showMessage(newest.message_id)) showMessage(linkedThreadId);
    onThreadShown();
  }, [linkedThreadId, loaded, messages, hasOlder, isLoadingOlder, loadOlder, showMessage, onThreadShown]);

  // The bar leaves once the card is on screen: the keyboard goes to the card with it.
  const openAsk = useCallback(() => {
    jump();
    requestAnimationFrame(() => mainRef.current?.querySelector<HTMLElement>('[data-worker-ask] :is(button, input, textarea, [tabindex])')?.focus({ preventScroll: true }));
  }, [jump]);

  const onSend = useCallback(
    (text: string, files: { path: string }[]) => {
      follow();
      // The quote says which message of the thread is meant, to the Agent and in the bubble.
      // A plain message continues the chat's last thread when it can, so small talk stays in one session.
      const where = replyTo ? { thread_root_id: replyTo.rootId } : { continue_thread: true };
      post({ text: replyTo?.quote ? withReply(replyTo.quote, text) : text, ...where, ...(files.length ? { files } : {}) });
      setReplyTo(null);
    },
    [follow, post, replyTo],
  );
  const promptHistory = useMemo(
    () => dm.messages.filter((m) => m.author === 'person' && (!m.user_id || m.user_id === viewerId)).map((m) => m.text),
    [dm.messages, viewerId],
  );

  if (dm.isLoading) {
    return <BotChatSkeleton />;
  }
  if (dm.isError && dm.messages.length === 0) {
    return (
      <ErrorState
        size="sm"
        className="flex-1 py-16"
        title={t('chat.openFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" onClick={() => void dm.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  const empty = shown.length === 0 && history.length === 0;
  // One card at a time: the next question follows the answer.
  const [askRoot, askSessionId] = asks.byRoot.entries().next().value ?? [null, null];
  const askedAbout = askRoot ? messages.find((message) => message.message_id === askRoot) : undefined;
  return (
    <div ref={mainRef} className={cn('@container/botchat relative flex min-h-0 flex-1 flex-col', loadReveal)}>
      {/* The top fade, as on dev's Bot chat: the bottom fade mirrored, the page colour at the top. */}
      <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 top-0 z-10 h-20 bg-linear-to-b to-transparent" />
      <div
        ref={scrollRef}
        onScroll={onScrollAndSee}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {empty ? (
          <div className={cn(COLUMN, 'pt-24 pb-40')}>{source.intro(true)}</div>
        ) : (
          <div ref={contentRef} className={cn(COLUMN, 'flex flex-col gap-4 pt-24 pb-40')}>
            <>
              {/* The intro opens the chat, above any history: an older chat whose log reads empty still has a top. */}
              {!dm.hasOlder ? source.intro(shown.length === 0) : null}
              {dm.hasOlder ? (
                <EarlierButton loading={dm.isLoadingOlder} load={dm.loadOlder} keepPlace={keepPlace} />
              ) : history.length > 0 ? (
                // The chat from before threads: its sessions' logs, up to the first stored message.
                <BotEarlierSessions
                  projectId={projectId}
                  sessionIds={history}
                  senderName={senderName}
                  runs={NO_RUNS}
                  shared={shared}
                  before={dm.messages[0]?.created_at ?? null}
                />
              ) : null}
              {rows.map((row) => (
                <Fragment key={row.key}>
                  {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                  <RowView row={row} {...groupProps} typing={false} unread={unread} resend={resendIfAllowed} />
                </Fragment>
              ))}
              {askSessionId ? (
                <div data-worker-ask="" className="contents">
                  <WorkerAsk key={askSessionId} projectId={projectId} sessionId={askSessionId} />
                </div>
              ) : null}
              <AsksElsewhere projectId={projectId} items={asks.elsewhere} />
            </>
          </div>
        )}
      </div>
      <div className="absolute inset-x-0 bottom-0">
        {/* The fade, as on dev's Bot chat: the page colour at the bottom, clear a little above the composer. */}
        <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t to-transparent" />
        <div className={cn(COLUMN, 'relative pb-4')}>
          <ScrollButton unseen={unseen} far={far} onClick={jump} />
          {askSessionId && away ? <AskBar count={asks.byRoot.size} about={askedAbout ? firstLine(askedAbout.text) : ''} onOpen={openAsk} /> : null}
          {canChat ? (
            <ReplyComposer replyTo={replyTo} onReplyChange={setReplyTo}>
              {source.composer({ scope: source.scope, placeholder: source.placeholder, disabled: !confirmed, history: promptHistory, onSend })}
            </ReplyComposer>
          ) : (
            <ClosedComposer />
          )}
        </div>
      </div>
    </div>
  );
}

/** The row key of the newest Agent message in any thread; null while there is none. */
function newestAgentKey(messages: readonly BotMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]!.author === 'agent') return dmKey(messages[i]!.message_id);
  return null;
}

/**
 * What the chat's asks wait on: each question or permission of a thread's
 * worker belongs to that thread (`byRoot`, root id → worker session), and is
 * answered at the end of the chat (`WorkerAsk`). Anything else (a review, a goal, an ask of
 * a session that is no worker here) waits on its own page (`elsewhere`).
 */
function useThreadAsks(projectId: string, botId: string, workers: BotChat['workers']) {
  const items = useNeedsYou(projectId, { bot: botId }).data?.items;
  return useMemo(() => {
    const rootBySession = new Map((workers ?? []).map((worker) => [worker.session_id, worker.thread_root_id]));
    const byRoot = new Map<string, string>();
    const elsewhere: NeedsYouItem[] = [];
    for (const item of items ?? []) {
      if (item.bot_id !== botId || item.kind === 'task_ready') continue;
      const root = item.session_id && (item.kind === 'question' || item.kind === 'permission') ? rootBySession.get(item.session_id) : undefined;
      if (root && item.session_id) byRoot.set(root, item.session_id);
      else if (askHref(projectId, item) !== null) elsewhere.push(item);
    }
    return { byRoot, elsewhere };
  }, [items, workers, botId, projectId]);
}

type ThreadAsksState = ReturnType<typeof useThreadAsks>;

/** The line under the chat for asks no thread here answers: how many, and the first one's page. */
function AsksElsewhere({ projectId, items }: { projectId: string; items: readonly NeedsYouItem[] }) {
  const t = useTranslations('botPage');
  const first = items[0];
  const href = first ? askHref(projectId, first) : null;
  if (!href) return null;
  return (
    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <span className="text-pretty">{t('chat.waitsElsewhere', { count: items.length })}</span>
      <span aria-hidden>·</span>
      <Link href={href} className="text-foreground hover:underline">
        {t('chat.openAsk')}
      </Link>
    </p>
  );
}

/**
 * The status bar above the composer while the Agent waits on the person and
 * its card is not on screen: what it is about, and Answer, which scrolls there.
 */
function AskBar({ count, about, onOpen }: { count: number; about: string; onOpen: () => void }) {
  const t = useTranslations('botPage');
  return (
    <div role="status" className="bg-muted mb-2 flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-sm">
      <span aria-hidden className="text-kortix-orange inline-flex shrink-0">
        <SessionDotMatrix size={12} />
      </span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{t('chat.threadNeedsInput', { count })}</span>
        {about ? <span className="text-muted-foreground"> · {about}</span> : null}
      </span>
      <Button variant="outline" size="sm" onClick={onOpen}>
        {t('chat.answerInThread')}
      </Button>
    </div>
  );
}

/** Older pages read to find a linked thread, at most. */
const LINK_PAGES_MAX = 10;

/**
 * The question or permission one worker session waits on, at the end of the
 * chat, with the same card as the session page (`BotAsks`). The answer goes to
 * that worker, so its work goes on where it stopped. More than one worker
 * waiting: one card at a time, and the next one follows the answer.
 */
function WorkerAsk({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = useSession(projectId, sessionId);
  const ask = useBotAsk(session);
  return <BotAsks session={session} ask={ask} />;
}

/** Where an ask is answered: a thread worker's ask links to the Agent page, so it opens its own session instead. */
function askHref(projectId: string, item: Pick<NeedsYouItem, 'href' | 'session_id'>): string | null {
  if (item.href.startsWith('/bot/')) return item.session_id ? uiRoutes().session(projectId, item.session_id) : null;
  return needsYouHref(projectId, item);
}

/**
 * The composer of a threaded chat: the session composer's card (editor,
 * paste, dictation, send) with no session behind it. A send posts the text
 * and its files as the paths the Agent's session reads (`files: [{ path }]`).
 * A Drive file picked with `@` is sent from where the session mounts it: the
 * sender's folder at `/drives/me`, the Agent's folder at `/drives/agent`.
 * With Drive on, a file from the device (Upload, ⌘U, drop, paste) is first
 * uploaded to `<my folder>/Uploads/<stamp>/`, one folder per send. With Drive
 * off the composer offers no way to add one (`hideUpload`). A failed upload
 * keeps the draft. The draft is kept per chat (`scope`).
 */
function AgentMessageComposer({
  projectId,
  agentFolder,
  scope,
  placeholder,
  disabled,
  history,
  onSend,
}: ThreadComposerProps & {
  projectId: string;
  /** The Agent's Drive folder its sessions mount at `/drives/agent`; null: none (off). */
  agentFolder: string | null;
}) {
  const t = useTranslations('botPage.chat');
  const draftScope = useMemo(() => ({ kind: 'session' as const, sessionId: scope }), [scope]);
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const viewerId = useUiViewerId();
  const queryClient = useQueryClient();
  const handleSend = useCallback(
    async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
      const picked = files ?? [];
      const refuse = (): never => {
        errorToast(t('driveFilesOnly'));
        throw new Error('drive_files_only');
      };
      // A link (remote file) has no Drive path and nothing to upload.
      if (picked.some((file) => file.kind !== 'local')) refuse();
      const local = picked.filter((file) => file.kind === 'local');
      let personalFolder: string | null = null;
      let driveId: string | null = null;
      if (local.length > 0) {
        if (!drivesOn) refuse();
        try {
          const drive = await queryClient.fetchQuery(projectDriveQueryOptions(projectId, viewerId));
          personalFolder = drive.personalFolder;
          driveId = drive.driveId;
        } catch {
          errorToast(t('uploadFailed'));
          throw new Error('drive_unavailable');
        }
      }
      const folders = { personalFolder, agentFolder };
      // Refuse an unmounted Drive pick before anything uploads.
      if (local.some((file) => file.drivePath && !boxPathOf(file.drivePath, folders))) refuse();
      const toUpload = local.filter((file) => !file.drivePath);
      if (toUpload.length > 0 && (!personalFolder || !driveId)) {
        errorToast(t('uploadFailed'));
        throw new Error('drive_unavailable');
      }
      const folder = toUpload.length > 0 ? uploadFolderOf(personalFolder!, new Date()) : '';
      const taken = new Set<string>();
      let drivePaths: string[];
      try {
        drivePaths = await Promise.all(
          local.map(async (file) => {
            if (file.drivePath) return file.drivePath;
            // Two files with one name in one send: number the later one.
            let name = file.file.name || 'file';
            for (let n = 2; taken.has(name); n += 1) name = `${n}-${file.file.name || 'file'}`;
            taken.add(name);
            const path = `${folder}/${name}`;
            await uploadDriveFile(driveId!, path, file.file);
            return path;
          }),
        );
      } catch {
        errorToast(t('uploadFailed'));
        throw new Error('upload_failed');
      }
      const paths = drivePaths.map((path) => boxPathOf(path, folders));
      if (paths.some((path) => path === null)) refuse();
      onSend(appendMentionRefs(text.trim(), mentions), paths.map((path) => ({ path: path! })));
      attachments?.release();
    },
    [agentFolder, drivesOn, onSend, projectId, queryClient, t, viewerId],
  );
  return (
    <SessionChatInput
      inline
      cardClassName={CARD_CLASS}
      projectId={projectId}
      draftScope={draftScope}
      hideAgentPicker
      hideModelPicker
      hideContextMeter
      hideUpload={!drivesOn}
      disabled={disabled}
      promptHistory={history}
      underbarPlacement="inline"
      slashMenuPlacement="above"
      parentClassName="max-w-none px-0"
      placeholder={placeholder}
      hint={placeholder}
      canStop={false}
      onSend={handleSend}
    />
  );
}

/** The Agent card: a pill while it is one row, the card's own radius once the text wraps (as `BotComposer`). */
const CARD_CLASS = 'data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full';
