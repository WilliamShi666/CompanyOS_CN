'use client';

import {
  ApiError,
  uploadDriveFile,
  type Bot,
  type BotChat,
  type BotChatWorker,
  type BotMessage,
  type NeedsYouItem,
} from '@kortix/sdk';
import {
  classifySendError,
  projectDriveQueryOptions,
  useBotMessages,
  useBotThreadLiveReply,
  useFeatureFlag,
  useNeedsYou,
  useSendBotMessage,
  useSession,
  type BotMessageDraft,
  type BotMessagesView,
  type KortixSendError,
} from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { ProjectScope } from '../../internal/project-scope';
import { randomUUID } from '../../internal/lib/utils/random-uuid';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewerId } from '../../providers/ui-provider';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { SpaceMentionContext, type SpaceMentionSource } from '../../session/composer/menus/space-mentions';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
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
import { dmKey, liveKey } from './bot-conversation-dm';
import { BotConversationEmpty } from './bot-conversation-empty';
import { conversationRows, messageTime, parseReply, showSender, type ConversationItem, type ConversationRow } from './bot-conversation-items';
import { RowView, UnreadLine, WorkingLine } from './bot-conversation-rows';
import { FlatRowView, FlatWorkingRow, type ChatAuthor, type ChatAuthorRef } from './bot-flat-row-view';
import { flatRows } from './bot-flat-rows';
import { anyThreadWaits, runningRoots, threadedTimeline, threadItems, threadMessages, threadWaits, threadWorker } from './bot-conversation-threads';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { BotAsks, useBotAsk } from './bot-asks';
import { BotEarlierSessions } from './bot-earlier-sessions';
import { boxPathOf, uploadFolderOf } from './bot-file-paths';
import { addressedAgent, threadReplyAgent } from '../board/board-mentions';
import { needsYouHref } from './bot-needs-you-section';

/** How often the chat (its workers) re-reads while something works or waits (ms). */
export const LIVE_CHAT_MS = 5_000;
const NO_RUNS: never[] = [];

/** A person's post to a threaded chat: a 1:1 send, or a channel post that may address an agent (`agent_name`). */
export type ThreadedDraft = Omit<BotMessageDraft, 'message_id'> & { agent_name?: string };

/** A send that the server refused: drawn as "Not sent" with Retry, which sends the same draft (the same `message_id`). */
interface FailedSend {
  key: string;
  draft: ThreadedDraft & { message_id: string };
  at: string;
  error: KortixSendError | null;
  /** The refusal in words, drawn under "Not sent" with no error row (the Agent's thread limit). */
  note?: string;
}

/** The send state the main view and the thread panel share. */
export interface ThreadedSend {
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
export function useThreadedSend(projectId: string, bot: Bot, stored: readonly BotMessage[]): ThreadedSend {
  const t = useTranslations('botPage.chat');
  const { mutateAsync } = useSendBotMessage(projectId, bot.bot_id);
  return useThreadedSendWith(mutateAsync, t('threadLimit', { name: bot.name }), stored);
}

/**
 * The send state of any threaded chat (`useThreadedSend`), over the store's
 * own send: a 1:1's `useSendBotMessage`, a channel's post. `limitNote`: what
 * "Not sent" says for the thread limit.
 */
export function useThreadedSendWith(
  mutateAsync: (draft: ThreadedDraft & { message_id: string }) => Promise<unknown>,
  limitNote: string,
  stored: readonly BotMessage[],
): ThreadedSend {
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
export function useNow(active: boolean): number {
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
export function useRefetchWhenDone(running: string, refetch: () => unknown) {
  const before = useRef(running);
  useEffect(() => {
    const now = new Set(running.split(','));
    const ended = before.current.split(',').some((id) => id !== '' && !now.has(id));
    before.current = running;
    if (ended) void refetch();
  }, [running, refetch]);
}

/** Re-run `refetch` every `ms` while `active`. The callback is held in a ref: a re-render never restarts the interval. */
export function usePoll(refetch: () => unknown, active: boolean, ms: number) {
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
export function useRefetchWhenAnswered(messages: readonly BotMessage[], workers: readonly BotChatWorker[] | null | undefined, refetch: () => unknown) {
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

/**
 * What a threaded conversation reads and draws that differs between an
 * Agent's 1:1 chat and a channel (`../board/channel-view.tsx`). The rows, the
 * thread panel, the live reply and the send state are the same code.
 */
export interface ThreadedSource {
  /** Keys the main composer's draft: `agent-chat:<bot_id>`, `channel:<channel_id>`. */
  scope: string;
  /** Keys a thread composer's draft. */
  threadScope: (rootId: string) => string;
  /** The conversation's workers, running first. */
  workers: readonly BotChatWorker[] | undefined;
  /** People who write here: more than one draws other people's runs on the left. */
  memberCount: number;
  /** The viewer may post. */
  canPost: boolean;
  /** A channel: only a thread that addressed an agent waits on one (`threadAddressed`). */
  addressedOnly?: boolean;
  /** The main composer's placeholder. */
  placeholder: string;
  /** The Agent whose Scheduled list a reminder chip reads (a 1:1). */
  botId?: string;
  /** The Agent whose read state the chat marks once its newest answer is on screen; null: none (a channel). */
  readBot: Pick<Bot, 'bot_id' | 'unread'> | null;
  /** A channel: who wrote each run (`GroupProps.author`). Absent: other people's names in a shared 1:1. */
  author?: (item: ConversationItem) => ReactNode;
  /**
   * How the rows draw. `bubbles` (default): the Agent 1:1, bubbles on two
   * sides. `flat`: a channel, as Slack draws one (`FlatRowView`): every message
   * on the left, each thread behind one summary line, full width; `who` names
   * the authors.
   */
  layout?: 'bubbles' | 'flat';
  /** `layout: 'flat'`: who an author is, by ref. */
  who?: (ref: ChatAuthorRef) => ChatAuthor;
  /** The conversation's top; `threaded`: nothing follows it yet. */
  intro: (threaded: boolean) => ReactNode;
  /** Sessions from before threads (a 1:1): their logs read above the first stored message. */
  history: readonly string[];
  /** The composer of the main column and of a thread panel. */
  composer: (props: ThreadComposerProps) => ReactNode;
}

/** What the conversation hands its composer. `onSend`'s `agentName`: the agent a channel post addresses. */
export interface ThreadComposerProps {
  scope: string;
  placeholder: string;
  inputLabel?: string;
  disabled: boolean;
  history: readonly string[];
  onSend: (text: string, files: { path: string }[], agentName?: string | null) => void;
  autoFocus?: boolean;
  /** The main composer: a send starts a new thread, so in a channel one that names no agent goes to its lead (`addressedAgent`). */
  topLevel?: boolean;
}

/** What waits on the person in a threaded chat (`useThreadAsks`). A channel has none yet. */
export const NO_THREAD_ASKS: ThreadAsksState = { byRoot: new Map(), elsewhere: [] };

/**
 * The threaded Agent chat (`BotChat.workers` present): the stored messages,
 * with no session mounted for the chat. The main column holds the top-level
 * messages; a message with a thread carries a summary row that opens the
 * thread in the right panel (`BotThreadPanel`). The main composer posts a new
 * top-level message (a new thread); the panel's composer replies in its
 * thread. `layout` draws the page around it (`BotLayout`).
 */
export function BotThreadedChat({
  projectId,
  bot,
  chat,
  confirmed,
  refetchChat,
  openThreadId,
  onOpenThread,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: BotChat;
  /** This mount's chat read has answered: sends are allowed. */
  confirmed: boolean;
  refetchChat: () => unknown;
  openThreadId: string | null;
  onOpenThread: (rootId: string | null) => void;
  /** The page around the chat, given the main column and the thread panel. */
  layout: (main: ReactNode, thread: ReactNode) => ReactNode;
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
  const busy = running || waiting;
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
  // A drive path resolves against a session's mounts: any session of the chat has the Agent's folder.
  const mountSession = chat.session_id || workerIds[0] || '';
  // The Agent's folder is mounted only while its Drive folder is on.
  const agentFolder = bot.drive_enabled === false ? null : (bot.drive_path ?? null);
  const history = useMemo(() => {
    const own = new Set(workers.map((worker) => worker.session_id));
    // The chat's session from before threads still holds its history: it reads as the newest older session.
    return [...new Set([...(chat.session_id && !own.has(chat.session_id) ? [chat.session_id] : []), ...chat.previous_session_ids])];
  }, [workers, chat.session_id, chat.previous_session_ids]);
  const source = useMemo<ThreadedSource>(
    () => ({
      scope: `agent-chat:${bot.bot_id}`,
      threadScope: (rootId) => `agent-thread:${rootId}`,
      workers: chat.workers ?? undefined,
      memberCount: chat.member_count,
      canPost: bot.access.use,
      placeholder: t('chat.placeholder', { name: bot.name }),
      botId: bot.bot_id,
      readBot: bot,
      intro: (threaded) => <BotConversationEmpty bot={bot} threaded={threaded} />,
      history,
      composer: (props) => <AgentMessageComposer projectId={projectId} agentFolder={agentFolder} {...props} />,
    }),
    [bot, chat.workers, chat.member_count, t, history, projectId, agentFolder],
  );

  const main = (
    <ThreadedConversation
      projectId={projectId}
      source={source}
      dm={dm}
      send={send}
      confirmed={confirmed}
      openThreadId={openThreadId}
      onOpenThread={onOpenThread}
      now={now}
      asks={asks}
    />
  );
  const thread = openThreadId ? (
    <BotThreadPanel
      key={openThreadId}
      projectId={projectId}
      botId={bot.bot_id}
      source={source}
      rootId={openThreadId}
      chatMessages={dm.messages}
      send={send}
      confirmed={confirmed}
      now={now}
      askSessionId={asks.byRoot.get(openThreadId) ?? null}
      onClose={() => onOpenThread(null)}
    />
  ) : null;
  return (
    // No session: a reply's "Remind me" has no chat session to set a reminder on, so it does not show.
    <ProjectScope projectId={projectId}>
      {mountSession ? <SessionDriveFilesScope projectId={projectId} sessionId={mountSession} /> : null}
      {layout(main, thread)}
    </ProjectScope>
  );
}

/** The workers' sessions are on screen: their turn ends do not toast "Turn finished" over the chat. */
export function useWorkersOnScreen(workerIds: readonly string[]) {
  const workerKey = workerIds.join(',');
  useEffect(() => {
    const offs = workerKey.split(',').filter(Boolean).map((id) => markSessionOnScreen(id));
    return () => offs.forEach((off) => off());
  }, [workerKey]);
}

/**
 * The main column of a threaded chat: each thread's root, the Agent's first
 * answer under it and the link to the rest, then the composer, which posts a
 * new top-level message. `source` holds what differs between a 1:1 and a channel.
 */
export function ThreadedConversation({
  projectId,
  source,
  dm,
  send,
  confirmed,
  openThreadId,
  onOpenThread,
  now,
  asks,
}: {
  projectId: string;
  source: ThreadedSource;
  dm: BotMessagesView;
  send: ThreadedSend;
  confirmed: boolean;
  openThreadId: string | null;
  onOpenThread: (rootId: string | null) => void;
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
  const addressedOnly = source.addressedOnly ?? false;
  const flat = source.layout === 'flat' && !!source.who;
  const { failures, post, resend } = send;
  const shown = useMemo<ConversationItem[]>(() => {
    // A reply that did not send in a thread: its root's summary says so while the panel is closed.
    const unsentRoots = new Set(failures.flatMap((entry) => (entry.draft.thread_root_id ? [entry.draft.thread_root_id] : [])));
    return [
      ...threadedTimeline({ messages: dm.messages, workers, unsentRoots, now, addressedOnly, collapsed: flat }),
      ...failures.filter((entry) => !entry.draft.thread_root_id).map((entry) => failedItem(entry, viewerId)),
    ];
  }, [dm.messages, workers, now, failures, viewerId, addressedOnly, flat]);
  const rows = useMemo(() => (flat ? [] : conversationRows(shown, viewerId, shared)), [flat, shown, viewerId, shared]);
  const flatList = useMemo(() => (flat ? flatRows(shown) : []), [flat, shown]);

  const { scrollRef, contentRef, onScroll, unseen, far, atEnd, follow, jump, keepPlace, reveal } = useConversationScroll(shown, false);
  const loaded = !dm.isLoading;
  const enter = useEnteringKeys(shown, loaded);
  const unread = useUnreadMarker(shown, loaded, atEnd);
  // Read once the newest Agent message, in any thread, is on screen.
  const lastReplyKey = newestAgentKey(dm.messages);
  const markSeen = useMarkReadWhenSeen(projectId, source.readBot, lastReplyKey, loaded, atEnd);
  const onScrollAndSee = useCallback(() => {
    onScroll();
    markSeen();
  }, [onScroll, markSeen]);

  // Reply on a message opens its thread: the reply goes there. The Agent's answer shown under a root opens that root's thread.
  const messages = dm.messages;
  const openThread = useCallback(
    (item: ConversationItem) => {
      if (!item.key.startsWith('dm:')) return;
      const id = item.key.slice(3);
      onOpenThread(messages.find((message) => message.message_id === id)?.thread_root_id ?? id);
    },
    [onOpenThread, messages],
  );
  const groupProps = useMemo(
    () => ({
      enter,
      workHref: '',
      sessionId: '',
      botId: source.botId,
      onReply: canChat ? openThread : undefined,
      senderName,
      author: source.author,
      onOpenThread,
      openThreadId,
    }),
    [enter, source.botId, source.author, canChat, openThread, senderName, onOpenThread, openThreadId],
  );
  const resendIfAllowed = canChat && confirmed ? resend : undefined;
  const who = source.who;
  const flatProps = useMemo(
    () => (who ? { who, enter, onReply: canChat ? openThread : undefined, resend: resendIfAllowed, onOpenThread, openThreadId } : null),
    [who, enter, canChat, openThread, resendIfAllowed, onOpenThread, openThreadId],
  );

  const history = source.history;

  const mainRef = useRef<HTMLDivElement>(null);
  // An opened thread's root stays in view beside its panel: the panel's title does not repeat it.
  useEffect(() => {
    if (!openThreadId || !loaded) return;
    const node = mainRef.current?.querySelector<HTMLElement>(`[data-item-key="${CSS.escape(dmKey(openThreadId))}"]`);
    if (node) return reveal(node);
  }, [openThreadId, loaded, reveal]);

  const onSend = useCallback(
    (text: string, files: { path: string }[], agentName?: string | null) => {
      follow();
      post({ text, ...(files.length ? { files } : {}), ...(agentName ? { agent_name: agentName } : {}) });
    },
    [follow, post],
  );
  // A channel reads full width, as Slack does: each row carries its own inset (`MessageRow`'s `px-5`).
  const column = flat ? FLAT_COLUMN : COLUMN;
  const promptHistory = useMemo(
    () => dm.messages.filter((m) => m.author === 'person' && (!m.user_id || m.user_id === viewerId) && !m.thread_root_id).map((m) => m.text),
    [dm.messages, viewerId],
  );

  if (dm.isLoading) {
    return (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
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
  return (
    <div ref={mainRef} className="@container/botchat relative flex min-h-0 flex-1 flex-col">
      {/* The top fade, as on dev's Bot chat: the bottom fade mirrored, the page colour at the top. */}
      <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 top-0 z-10 h-20 bg-linear-to-b to-transparent" />
      <div
        ref={scrollRef}
        onScroll={onScrollAndSee}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {empty ? (
          <div className={cn(column, flat ? 'pt-6' : 'pt-14', 'pb-40')}>{source.intro(true)}</div>
        ) : (
          <div ref={contentRef} className={cn(column, 'flex flex-col pb-40', flat ? 'pt-6' : 'gap-4 pt-14')}>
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
            {flatProps
              ? flatList.map((row) => (
                  <Fragment key={row.key}>
                    {row.type === 'item' && row.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                    <FlatRowView row={row} {...flatProps} />
                  </Fragment>
                ))
              : rows.map((row) => (
                  <Fragment key={row.key}>
                    {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                    <RowView row={row} {...groupProps} typing={false} unread={unread} resend={resendIfAllowed} />
                  </Fragment>
                ))}
            <AsksElsewhere projectId={projectId} items={asks.elsewhere} />
          </div>
        )}
      </div>
      <div className="absolute inset-x-0 bottom-0">
        {/* The fade, as on dev's Bot chat: the page colour at the bottom, clear a little above the composer. */}
        <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t to-transparent" />
        <div className={cn(column, flat && 'px-5', 'relative pb-4')}>
          <ScrollButton unseen={unseen} far={far} onClick={jump} />
          <ThreadInputBar roots={[...asks.byRoot.keys()].filter((root) => root !== openThreadId)} messages={dm.messages} onOpen={onOpenThread} />
          {canChat
            ? source.composer({ scope: source.scope, placeholder: source.placeholder, disabled: !confirmed, history: promptHistory, onSend, topLevel: true })
            : <ClosedComposer />}
        </div>
      </div>
    </div>
  );
}

/** A channel's column (`layout: 'flat'`): the pane's full width; each row carries its own inset. */
const FLAT_COLUMN = 'w-full min-w-0';

/** A 1:1's thread panel: the thread's own read (`useBotMessages`), live while its worker runs. */
function BotThreadPanel({ projectId, botId, ...props }: Omit<ThreadPanelProps, 'thread' | 'worker'> & { botId: string }) {
  const worker = threadWorker(props.source.workers, props.rootId);
  const running = worker?.status === 'running';
  const thread = useBotMessages(projectId, botId, { threadRootId: props.rootId, live: running, ...(worker ? { sessionIds: [worker.session_id] } : {}) });
  return <ThreadPanel projectId={projectId} {...props} thread={thread} worker={worker} />;
}

export interface ThreadPanelProps {
  projectId: string;
  source: ThreadedSource;
  rootId: string;
  /** The thread's own read: its root and every reply. */
  thread: BotMessagesView;
  /** The thread's worker (`threadWorker`); null: none yet. */
  worker: BotChatWorker | null;
  /** A channel: the agent of the thread's worker, which writes the live reply. */
  agentName?: string | null;
  chatMessages: readonly BotMessage[];
  send: ThreadedSend;
  confirmed: boolean;
  /** The chat's clock (`useNow`): it moves while something works or waits. */
  now: number;
  /** The worker session whose question or permission waits on the person in this thread; null: none. */
  askSessionId: string | null;
  onClose: () => void;
}

/**
 * One thread in the right panel: its root, every reply, and what its worker
 * writes now. The live reply comes from the worker's log while it runs
 * (`useBotThreadLiveReply`), until the post that carries it lands. Before any text, one spinner
 * line says it works. The composer replies in this thread.
 */
export function ThreadPanel({
  projectId,
  source,
  rootId,
  thread,
  worker,
  agentName = null,
  chatMessages,
  send,
  confirmed,
  now,
  askSessionId,
  onClose,
}: ThreadPanelProps) {
  const t = useTranslations('botPage');
  const viewerId = useUiViewerId();
  const shared = source.memberCount > 1;
  const canChat = source.canPost;
  const running = worker?.status === 'running';
  const messages = useMemo(() => threadMessages(rootId, thread.messages, chatMessages), [rootId, thread.messages, chatMessages]);
  const root = messages.find((message) => message.message_id === rootId) ?? null;
  const flat = source.layout === 'flat' && !!source.who;
  // A channel's thread: its worker's agent, else the one its root went to (named, or the lead) before the worker lists.
  const threadAgent = useMemo(
    () => agentName ?? messages.find((message) => message.message_id === rootId)?.agent_name ?? null,
    [agentName, messages, rootId],
  );
  // The worker ended after the thread's last read: read once more, so its last reply shows.
  const workerId = worker?.session_id ?? null;
  useRefetchWhenDone(running && workerId ? workerId : '', thread.refetch);

  // The worker's newest log, read while it runs: the reply it writes before the post lands.
  const live = useBotThreadLiveReply(projectId, workerId, { enabled: running, threadRootId: rootId, messages });

  const { failures, post, resend } = send;
  const working =
    running || (root !== null && threadWaits(messages.filter((m) => m.message_id !== rootId), root, now, source.addressedOnly ?? false));
  const shown = useMemo<ConversationItem[]>(() => {
    const items = [
      ...threadItems(messages),
      ...failures.filter((entry) => entry.draft.thread_root_id === rootId).map((entry) => failedItem(entry, viewerId)),
    ];
    if (live?.messageId && live.text && !live.postedAs)
      items.push({
        kind: 'bot',
        key: liveKey(live.messageId),
        text: live.text,
        at: messageTime(live.at),
        streaming: live.streaming,
        post: 'live',
        // A channel: the live reply is its worker's agent, so it joins that agent's run.
        ...(threadAgent ? { agentName: threadAgent } : {}),
      });
    return items;
  }, [messages, failures, rootId, viewerId, live, threadAgent]);
  const rows = useMemo(
    () => (flat ? [] : withRepliesLine(conversationRows(shown, viewerId, shared), dmKey(rootId))),
    [flat, shown, viewerId, shared, rootId],
  );
  const flatList = useMemo(() => (flat ? flatRows(shown, { repliesAfter: dmKey(rootId) }) : []), [flat, shown, rootId]);
  const rootLine = root ? parseReply(root.text).text.trim().split('\n')[0]!.trim() : '';
  const replyCount = useMemo(() => messages.filter((m) => m.message_id !== rootId && m.source !== 'notice').length, [messages, rootId]);
  const { scrollRef, contentRef, onScroll, unseen, far, follow, jump } = useConversationScroll(shown, working);
  // This panel's composer answers the page's focus requests and type-ahead while it is open, not the main one.
  const panelRef = useRef<HTMLElement>(null);
  useOwnComposerFocus(panelRef, canChat && confirmed && root !== null);
  const enter = useEnteringKeys(shown, !thread.isLoading);
  const groupProps = useMemo(
    () => ({ enter, workHref: '', sessionId: '', botId: source.botId, author: source.author }),
    [enter, source.botId, source.author],
  );
  const lastStreaming = shown[shown.length - 1]?.kind === 'bot' && (shown[shown.length - 1] as { streaming: boolean }).streaming;

  const onSend = useCallback(
    (text: string, files: { path: string }[], addressed?: string | null) => {
      follow();
      // A thread that has an agent keeps it: a casual `@other` must not send `agent_name` (`409 board_thread_agent`).
      const agent_name = threadReplyAgent(addressed ?? null, threadAgent);
      post({ text, thread_root_id: rootId, ...(files.length ? { files } : {}), ...(agent_name ? { agent_name } : {}) });
    },
    [follow, post, rootId, threadAgent],
  );
  const resendIfAllowed = canChat && confirmed ? resend : undefined;
  const who = source.who;
  const repliesLine = useMemo(
    () =>
      replyCount > 0 ? (
        <div className="px-5 py-2">
          <RepliesLine count={replyCount} />
        </div>
      ) : null,
    [replyCount],
  );
  const flatProps = useMemo(() => (who ? { who, enter, resend: resendIfAllowed, repliesLine } : null), [who, enter, resendIfAllowed, repliesLine]);
  const promptHistory = useMemo(
    () => messages.filter((m) => m.author === 'person' && (!m.user_id || m.user_id === viewerId)).map((m) => m.text),
    [messages, viewerId],
  );

  // Esc in the panel closes it, as the details panel does, unless a field, a menu or a dialog takes the key.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
    onClose();
  };

  let body: ReactNode;
  if (thread.isLoading && !root) {
    body = (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  } else if (!root && thread.isError) {
    body = (
      <ErrorState
        size="sm"
        className="flex-1 py-16"
        title={t('chat.threadLoadFailed')}
        action={
          <Button variant="outline" onClick={() => void thread.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else {
    body = (
      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div ref={contentRef} className={cn('@container/botchat flex min-w-0 flex-col pb-40', flat ? 'pt-2' : 'gap-4 px-4 pt-3')}>
          {flatProps
            ? flatList.map((row) => <FlatRowView key={row.key} row={row} {...flatProps} />)
            : rows.map((row) =>
                row === REPLIES_LINE ? (
                  replyCount > 0 ? <RepliesLine key={row.key} count={replyCount} /> : null
                ) : (
                  <RowView key={row.key} row={row} {...groupProps} typing={false} unread={NO_LINE} resend={resendIfAllowed} />
                ),
              )}
          {working && !lastStreaming ? (
            flatProps ? (
              <FlatWorkingRow author={threadAgent ? flatProps.who({ kind: 'agent', name: threadAgent }) : null} text={live?.activity || undefined} />
            ) : (
              <WorkingLine text={live?.activity || undefined} />
            )
          ) : null}
          {/* The worker's question or permission: right after the thread's last message, as the session page draws it. */}
          {askSessionId ? <WorkerAsks projectId={projectId} sessionId={askSessionId} /> : null}
        </div>
      </div>
    );
  }

  return (
    <aside ref={panelRef} data-bot-panel aria-label={t('chat.threadTitle')} onKeyDown={onKeyDown} className="bg-background relative flex min-h-0 w-full flex-1 flex-col">
      <div className="kx-titlebar-row relative flex h-11 shrink-0 items-center gap-1 px-2">
        <h2 className="min-w-0 flex-1 truncate px-1 text-sm font-medium">
          {t('chat.threadTitle')}
          {/* Which thread: the root's first line, as the main column may have scrolled it away. A real space
              (with `ml-1`, the old `ml-2` gap) keeps "Thread" a word of its own in the heading's accessible name. */}
          {rootLine ? (
            <>
              {' '}
              <span className="text-muted-foreground ml-1 font-normal">{rootLine}</span>
            </>
          ) : null}
        </h2>
        {worker ? (
          <Button asChild variant="ghost">
            <Link href={uiRoutes().session(projectId, worker.session_id)}>{t('chat.viewWork')}</Link>
          </Button>
        ) : null}
        <Hint label={t('chat.closeThread')} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t('chat.closeThread')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {body}
        <div className="absolute inset-x-0 bottom-0">
          <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t to-transparent" />
          <div className={cn('relative pb-4', flat ? 'px-5' : 'px-4')}>
            <ScrollButton unseen={unseen} far={far} onClick={jump} />
            {canChat && root ? (
              source.composer({
                scope: source.threadScope(rootId),
                placeholder: t('chat.threadPlaceholder'),
                inputLabel: t('chat.threadPlaceholder'),
                disabled: !confirmed,
                history: promptHistory,
                onSend,
                autoFocus: true,
              })
            ) : canChat ? null : (
              <ClosedComposer />
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}

const NO_LINE = { key: null, lineRef: () => {} };

/** The composer's editor inside `container`. */
function editorIn(container: HTMLElement | null): HTMLElement | null {
  return container?.querySelector<HTMLElement>('[contenteditable="true"]') ?? null;
}

/** What keeps the keyboard from the composer, as `useComposerFocus` reads it: a field always; for a typed key also a control, a menu or a dialog. */
const FIELD = 'input, textarea, select, [contenteditable="true"]';
const KEYBOARD_OWNER = `${FIELD}, button, a, [role="dialog"], [role="alertdialog"], [role="menu"], [role="menuitem"], [role="listbox"], [role="option"]`;
function keyboardTaken(paste: boolean): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest(paste ? FIELD : KEYBOARD_OWNER)) return true;
  return !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]');
}

/**
 * While `enabled`, the composer in `container` takes the page's composer
 * focus: the `focus-session-textarea` request, typing with nothing focused,
 * and ⌘V outside a field. Every composer listens for these on `window`
 * (`useComposerFocus`), and the main one, mounted first, would win the
 * keyboard. These listeners run first (capture, on `window`): the request
 * stops here, and a key moves focus into this editor before the others look,
 * so they see a focused editor and leave it. The browser then types the key
 * (or pastes) into this editor.
 */
function useOwnComposerFocus(container: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const onFocusRequest = (event: Event) => {
      const editor = editorIn(container.current);
      if (!editor) return;
      event.stopImmediatePropagation();
      editor.focus();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      const paste = (event.metaKey || event.ctrlKey) && (event.key === 'v' || event.key === 'V');
      const typed = !event.metaKey && !event.ctrlKey && event.key.length === 1 && event.key !== ' ';
      if (!paste && !typed) return;
      const editor = editorIn(container.current);
      if (!editor || keyboardTaken(paste)) return;
      editor.focus();
    };
    window.addEventListener('focus-session-textarea', onFocusRequest, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('focus-session-textarea', onFocusRequest, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [container, enabled]);
}

/** The row key of the newest Agent message in any thread; null while there is none. */
function newestAgentKey(messages: readonly BotMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]!.author === 'agent') return dmKey(messages[i]!.message_id);
  return null;
}

/** The place of the thread panel's "N replies" line in its rows: after the root's row. */
const REPLIES_LINE: ConversationRow = { type: 'time', key: 'replies-line', at: '' };

/**
 * The thread's rows with the "N replies" line after the root. The root is the
 * first message: a reply of the same person joins its run, so the run is cut
 * after the root and the line goes between. Pure.
 */
function withRepliesLine(rows: readonly ConversationRow[], rootKey: string): ConversationRow[] {
  const out: ConversationRow[] = [];
  let placed = false;
  for (const row of rows) {
    if (placed || row.type !== 'group' || row.items[0]?.key !== rootKey) {
      out.push(row);
      continue;
    }
    placed = true;
    const [root, ...rest] = row.items;
    out.push({ ...row, items: [root!] }, REPLIES_LINE);
    if (rest.length > 0) out.push({ ...row, key: rest[0]!.key, items: rest });
  }
  return out;
}

/** The hairline under a thread's root, with how many replies follow. */
function RepliesLine({ count }: { count: number }) {
  const t = useTranslations('botPage.chat');
  return (
    <div role="separator" className="text-muted-foreground flex items-center gap-2 text-xs tabular-nums">
      <span className="shrink-0">{t('threadReplies', { count })}</span>
      <span aria-hidden className="border-border flex-1 border-t" />
    </div>
  );
}

/**
 * The Agent's asks the chat cannot answer in place (a question, an approval
 * of a thread's worker, an ask of a task): one quiet line with Open, which
 * goes to the session that asks. Nothing when there is none.
 */
/**
 * What the chat's asks wait on: each question or permission of a thread's
 * worker belongs to that thread (`byRoot`, root id → worker session), and is
 * answered in the thread's panel. Anything else (a review, a goal, an ask of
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
 * The status bar above the main composer while a thread waits on the person:
 * which thread, and Answer, which opens it in the right panel where its ask is.
 * The thread open now is not named again.
 */
function ThreadInputBar({
  roots,
  messages,
  onOpen,
}: {
  roots: readonly string[];
  messages: readonly BotMessage[];
  onOpen: (rootId: string) => void;
}) {
  const t = useTranslations('botPage');
  const first = roots[0];
  if (!first) return null;
  const root = messages.find((message) => message.message_id === first);
  const line = root ? root.text.split('\n')[0]?.trim() : '';
  return (
    <div role="status" className="bg-muted/60 mb-2 flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-sm">
      <span aria-hidden className="text-kortix-orange inline-flex shrink-0">
        <SessionDotMatrix size={12} />
      </span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{t('chat.threadNeedsInput', { count: roots.length })}</span>
        {line ? <span className="text-muted-foreground"> · {line}</span> : null}
      </span>
      <Button variant="outline" size="sm" onClick={() => onOpen(first)}>
        {t('chat.answerInThread')}
      </Button>
    </div>
  );
}

/**
 * The questions and permissions of one thread's worker session, answered in
 * the chat with the same card as the session page (`BotAsks`). The answer goes
 * to that worker, so its thread goes on where it stopped.
 */
function WorkerAsks({ projectId, sessionId }: { projectId: string; sessionId: string }) {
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
 * keeps the draft. The draft is kept per chat or per thread (`scope`).
 */
export function AgentMessageComposer({
  projectId,
  agentFolder,
  mentionSource = null,
  scope,
  placeholder,
  inputLabel,
  disabled,
  history,
  onSend,
  autoFocus,
  topLevel = false,
}: ThreadComposerProps & {
  projectId: string;
  /** The Agent's Drive folder its sessions mount at `/drives/agent`; null: none (off, or a channel). */
  agentFolder: string | null;
  /**
   * A channel: its `@` menu lists the channel's agents (`SpaceMentionContext`).
   * The first agent a send names, by a chip or by `@name` in its text, is the
   * one it addresses (`addressedAgent`); its chip stays `@name` in the text.
   */
  mentionSource?: SpaceMentionSource | null;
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
      if (mentionSource) {
        // A channel: an agent chip is already `@name` in the text, and it addresses that agent; no reference block.
        const agents = mentionSource.agents.map((agent) => agent.name);
        // A new thread that names no agent goes to the channel's lead; a thread reply never does.
        const agentName = addressedAgent(text, mentions, agents, { topLevel });
        const refs = mentions?.filter((mention) => mention.kind !== 'agent');
        onSend(appendMentionRefs(text.trim(), refs), paths.map((path) => ({ path: path! })), agentName);
      } else {
        onSend(appendMentionRefs(text.trim(), mentions), paths.map((path) => ({ path: path! })));
      }
      attachments?.release();
    },
    [agentFolder, drivesOn, onSend, projectId, queryClient, t, viewerId, mentionSource, topLevel],
  );
  const input = (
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
      inputLabel={inputLabel}
      canStop={false}
      autoFocus={autoFocus}
      onSend={handleSend}
    />
  );
  return mentionSource ? <SpaceMentionContext.Provider value={mentionSource}>{input}</SpaceMentionContext.Provider> : input;
}

/** The Agent card: a pill while it is one row, the card's own radius once the text wraps (as `BotComposer`). */
const CARD_CLASS = 'data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full';
