/**
 * The decoupled agent chat (flag `kortix_v2_ux`): a person's 1:1 with an agent
 * is a stored conversation, and sessions are the hidden workers of its
 * threads, the way the Slack connector works. The spec is
 * `.agents/skills/kortix-bot/references/decoupled-chat.md`.
 *
 *   a person posts          → the message is stored and one job is queued, in one transaction
 *   a top-level message     → a new thread: its own worker session, created by the job
 *   a reply in a thread     → the thread's worker: steers its running turn, or starts the next one
 *   the worker is gone      → a new worker for that thread, which reads the thread first
 *   the worker answers      → `kortix board post`, or its turn's last text (messages.ts)
 *   the worker's turn fails → a notice in its thread
 *
 * Jobs of one thread run one at a time, in send order (`order` = chat and
 * thread root): a reply never overtakes the message that started its worker.
 * Two threads run at once: one long task never blocks a new question.
 *
 * A worker's first prompt quotes every message of its thread stored so far,
 * and records the highest `seq` it quoted (`AGENT_CHAT_QUOTED_SEQ_KEY`, in
 * the create's session metadata). A message at or below that `seq` is never
 * delivered to that worker again.
 *
 * Persisted keys (never change them: the queue and the lifecycle keep them):
 *   queue            `agent-chat.messages` (1:1), `agent-chat.channel-messages` (channel)
 *   job              `agent-chat-msg:<message_id>`, then `…:wait-<n>` while the worker waits for capacity
 *   job order        `agent-chat:<chat_id>:<thread_root_id>`
 *   worker create    `agent-chat:create:<chat_id>:<thread_root_id>:<n>`, n = earlier workers of the thread;
 *                    `…:<n>:retry-<k>` after that create failed for good k times
 *   delivery         `agent-chat:msg:<message_id>`
 *
 * A channel (`agent_chats.kind = 'channel'`, flag `kortix_v2_ux`, board-channels.ts)
 * uses the same router. Its thread's agent is its worker run's `agent_name`, else
 * the agent the message that woke it addressed (`agent_chat_messages.agent_name`).
 * A worker runs as the person whose message created it; a reply runs as its poster.
 * A message that addresses no agent, in a thread with no agent, queues no job.
 */
import type { BotMessage, PostPersonMessageBody } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { jobQueue, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { agentChatChannels, agentChatMessages, agentChatRuns, agentChats } from '@kortix/db/schema';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { enqueueJob, registerJobHandler, runQueueNow, type Job } from '../../../shared/job-queue';
import { captureProductEvent } from '../../../shared/product-analytics';
import { projectsView } from '../../../workspaces/rows';
import { displayNameOf } from '../../review-policy-view';
import { createSession, drainSessionLifecycleQueue, enqueueContinueSessionCommand } from '../../session-lifecycle';
import { BOT_SESSION_SOURCE } from '../bots/keys';
import type { ProjectRow } from '../serializers';
import { sessionContinues, upsertAgentChat } from './chat';
import { finishAgentChatRun, reopenAgentChatRun, type ReadyAgentChatTask } from './runs';
import { fileKindOf, postedFilePath, postThreadNotice, serializeChatMessage } from './messages';
import { botKindOf } from './task-events';
import { AgentBotError, botInvalid, loggedError } from './types';

type MessageRow = typeof agentChatMessages.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const AGENT_CHAT_QUEUE = 'agent-chat.messages';
/**
 * The routing jobs of channel messages: a queue of their own, so a replica that
 * predates channels (its router reads only 1:1 chats) never claims one.
 */
export const AGENT_CHAT_CHANNEL_QUEUE = 'agent-chat.channel-messages';

/** The queue that routes a chat's messages. Pure. */
function chatQueueOf(kind: string): string {
  return kind === 'channel' ? AGENT_CHAT_CHANNEL_QUEUE : AGENT_CHAT_QUEUE;
}
/** Workers of one chat that may run at once; a new thread past it answers `429 bot_thread_limit`. */
export const AGENT_CHAT_RUNNING_THREADS_MAX = 5;
/** The session metadata key of a worker: the highest `seq` of its thread its first prompt quoted. */
export const AGENT_CHAT_QUOTED_SEQ_KEY = 'agent_chat_quoted_seq';
/** The session metadata key of a worker: the agent's display name, for the notices of its thread. */
export const AGENT_CHAT_AGENT_NAME_KEY = 'agent_chat_agent_name';
/** Messages before a new thread's root that its worker's first prompt quotes. */
const CONTEXT_MESSAGES = 12;
/** The newest threads whose last agent reply a new thread's worker reads. */
const CONTEXT_THREADS = 3;
/** Agent replies read to find the newest threads' last replies. */
const CONTEXT_REPLY_SCAN = 50;
/** Thread messages a worker's first prompt quotes at most. */
const CONTEXT_THREAD_MESSAGES = 50;
/** The longest one quoted message, and all of them together. */
const CONTEXT_MESSAGE_CHARS = 1_500;
const CONTEXT_TOTAL_CHARS = 8_000;
/** An interactive chat gives up sooner than the queue's default (8): about 5 min of retries. */
const JOB_MAX_ATTEMPTS = 6;
/** A worker create takes the sandbox's start; a follow-up only queues. */
const JOB_VISIBILITY_MS = 3 * 60_000;
/** A message whose thread's worker still waits for capacity: queued again this often, at most this many times (about 35 min in all). */
const WAIT_DELAY_MS = 60_000;
const WAIT_MAX = 6;
/** Creates of one worker that failed for good before the thread gets a notice instead. */
const CREATE_RETRIES_MAX = 5;

const warn = (what: string, fields: Record<string, unknown>) => (error: unknown) => {
  logger.warn(`[agent-chat] ${what}`, { ...fields, error: loggedError(error) });
};

/** The agent a message is posted to, as the service resolved it. */
export interface ThreadAgent {
  slug: string;
  name: string;
}

/** A thread's root: the message itself for a top-level message. Pure. */
export function threadRootOf(row: Pick<MessageRow, 'messageId' | 'threadRootId'>): string {
  return row.threadRootId ?? row.messageId;
}

/** The job order of one thread: its jobs run one at a time, in send order. Pure. */
function threadOrderKey(chatId: string, root: string): string {
  return `agent-chat:${chatId}:${root}`;
}

/**
 * Threads of a chat that hold a worker or will start one: the running `thread`
 * runs, and the threads whose routing job is still queued or running and that
 * have no run yet. Read in the caller's transaction.
 */
async function busyThreadCount(tx: Tx, chatId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select (
      (select count(*) from ${agentChatRuns} r
        where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.status = 'running')
      + (select count(distinct j.order_key) from ${jobQueue} j
          where j.queue in (${AGENT_CHAT_QUEUE}, ${AGENT_CHAT_CHANNEL_QUEUE}) and j.status = 'queued' and j.order_key like ${`agent-chat:${chatId}:%`}
            and not exists (select 1 from ${agentChatRuns} r
              where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.thread_root_id::text = split_part(j.order_key, ':', 3)))
    )::int as n`);
  return Number([...rows][0]?.n ?? 0);
}

/**
 * The thread has a worker or one is starting: a `thread` run, or a queued
 * routing job. False: a post to it starts its first worker. Read in the
 * caller's transaction.
 */
async function threadStarted(tx: Tx, chatId: string, threadRootId: string): Promise<boolean> {
  const rows = await tx.execute<{ started: boolean }>(sql`
    select (
      exists (select 1 from ${agentChatRuns} r
        where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.thread_root_id::text = ${threadRootId})
      or exists (select 1 from ${jobQueue} j
        where j.queue in (${AGENT_CHAT_QUEUE}, ${AGENT_CHAT_CHANNEL_QUEUE}) and j.status = 'queued' and j.order_key = ${threadOrderKey(chatId, threadRootId)})
    ) as started`);
  return Boolean([...rows][0]?.started);
}

/**
 * Store a person's message and queue its routing (`POST /bots/:botId/messages`).
 * The service checked that the caller may use the agent. `message_id` is the
 * client's: a retry with the same id and the same text returns the stored row
 * (`created: false`) and queues nothing; the same id with anything else
 * answers `409 message_id_conflict`. A new thread past
 * {@link AGENT_CHAT_RUNNING_THREADS_MAX} busy threads answers `429
 * bot_thread_limit`: counted under the chat row's lock, so concurrent posts
 * count each other.
 */
export async function postPersonMessage(
  project: ProjectRow,
  userId: string,
  agent: ThreadAgent,
  body: PostPersonMessageBody,
): Promise<{ message: BotMessage; created: boolean }> {
  const chat = await upsertAgentChat(project.projectId, agent.slug, userId);
  return storePersonMessage(project, { chatId: chat.chatId, kind: 'dm' }, userId, body, agent);
}

/**
 * Store a person's message to a channel and queue its routing (board-channels.ts
 * checked the channel, the thread's agent and the caller's right to use it).
 * `agent`: the agent it wakes, stored on the row; null: it wakes nothing and no
 * job is queued. Same retry, reply and limit rules as {@link postPersonMessage}.
 */
export async function postChannelPersonMessage(
  project: ProjectRow,
  chatId: string,
  userId: string,
  agent: ThreadAgent | null,
  body: PostPersonMessageBody,
): Promise<{ message: BotMessage; created: boolean }> {
  return storePersonMessage(project, { chatId, kind: 'channel' }, userId, body, agent);
}

async function storePersonMessage(
  project: ProjectRow,
  chat: { chatId: string; kind: 'dm' | 'channel' },
  userId: string,
  body: PostPersonMessageBody,
  agent: ThreadAgent | null,
): Promise<{ message: BotMessage; created: boolean }> {
  const text = body.text.trim().slice(0, BOT_LIMITS.message_text_max);
  const files = (body.files ?? []).map((file) => {
    const path = postedFilePath(file.path);
    if (!path) throw botInvalid(`A file lies under /workspace/ or /drives/: ${file.path.slice(0, 200)}`);
    return { path, kind: fileKindOf(path) };
  });
  if (!text && files.length === 0) throw botInvalid('The message is empty.');

  const [stored] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, body.message_id)).limit(1);
  if (stored) return { message: sameRetry(stored, project.projectId, chat.chatId, userId, text, body.thread_root_id), created: false };

  const threadRootId = body.thread_root_id ?? null;
  if (threadRootId) {
    const [root] = await db
      .select({ threadRootId: agentChatMessages.threadRootId, source: agentChatMessages.source })
      .from(agentChatMessages)
      .where(and(eq(agentChatMessages.messageId, threadRootId), eq(agentChatMessages.chatId, chat.chatId)))
      .limit(1);
    // Only a top-level person or agent message starts a thread: a reply is never a root, nor a notice.
    if (!root || root.threadRootId !== null || root.source === 'notice') throw botInvalid('thread_root_id names no thread of this chat.');
  }

  const inserted = await db.transaction(async (tx) => {
    // The seq bump locks the chat row: posts of one chat run this block one at a time.
    const [bumped] = await tx
      .update(agentChats)
      .set({ lastMessageSeq: sql`${agentChats.lastMessageSeq} + 1`, updatedAt: new Date() })
      .where(eq(agentChats.chatId, chat.chatId))
      .returning({ seq: agentChats.lastMessageSeq });
    if (!bumped) return null;
    // Only a post that starts a thread's first worker counts against the limit: a new thread, or a reply
    // that wakes an agent in a thread with no worker yet (a channel thread nobody addressed, an agent's post).
    const startsWorker = agent !== null && (!threadRootId || !(await threadStarted(tx, chat.chatId, threadRootId)));
    if (startsWorker && (await busyThreadCount(tx, chat.chatId)) >= AGENT_CHAT_RUNNING_THREADS_MAX) {
      throw new AgentBotError(
        429,
        'bot_thread_limit',
        `${agent.name} is already working on ${AGENT_CHAT_RUNNING_THREADS_MAX} things. Reply in one of them, or wait until one is done.`,
      );
    }
    const seq = Number(bumped.seq);
    const [row] = await tx
      .insert(agentChatMessages)
      .values({
        messageId: body.message_id,
        chatId: chat.chatId,
        seq,
        author: 'person',
        source: 'person',
        userId,
        // No session: the message belongs to the chat, so deleting a worker never deletes it.
        sessionId: null,
        runId: null,
        taskId: null,
        threadRootId,
        // A channel row names the agent it addresses; a 1:1 row needs none (the chat's agent).
        agentName: chat.kind === 'channel' ? (agent?.slug ?? null) : null,
        text,
        files,
      })
      .onConflictDoNothing({ target: agentChatMessages.messageId })
      .returning();
    if (!row) return null;
    // A channel message that addresses no agent wakes nothing: stored, never routed.
    if (!agent) return row;
    // The job commits with the message: a stored message is always routed.
    await enqueueJob(
      chatQueueOf(chat.kind),
      `agent-chat-msg:${row.messageId}`,
      { message_id: row.messageId, agent_name: agent.name },
      { maxAttempts: JOB_MAX_ATTEMPTS, order: { key: threadOrderKey(chat.chatId, threadRootOf(row)), seq }, executor: tx },
    );
    return row;
  });
  if (!inserted) {
    // A concurrent retry of the same id committed first.
    const [raced] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, body.message_id)).limit(1);
    if (!raced) throw new AgentBotError(503, 'bot_chat_unavailable', 'The message was not stored. Try again.');
    return { message: sameRetry(raced, project.projectId, chat.chatId, userId, text, body.thread_root_id), created: false };
  }
  if (agent) void runQueueNow(chatQueueOf(chat.kind)).catch(() => undefined);
  captureProductEvent({
    userId,
    accountId: project.accountId,
    event: 'bot_message_posted',
    dedupeKey: inserted.messageId,
    properties: {
      project_id: project.projectId,
      author: 'person',
      via: chat.kind === 'channel' ? 'channel' : 'person',
      bot_kind: agent ? botKindOf(agent.slug) : null,
      thread: threadRootId ? 'reply' : 'new',
    },
  });
  return { message: serializeChatMessage(inserted, project.projectId), created: true };
}

/** A stored row a retry names: the same post, else `409 message_id_conflict`. */
function sameRetry(row: MessageRow, projectId: string, chatId: string, userId: string, text: string, threadRootId: string | undefined): BotMessage {
  const same =
    row.chatId === chatId && row.author === 'person' && row.userId === userId && row.text === text && (row.threadRootId ?? undefined) === threadRootId;
  if (!same) throw new AgentBotError(409, 'message_id_conflict', 'message_id names another message.');
  return serializeChatMessage(row, projectId);
}

/** The worker of a thread: its newest `thread` run, with the agent it runs (null on a 1:1 run: the chat's agent). */
async function threadWorker(chatId: string, threadRootId: string): Promise<{ runId: string; sessionId: string; agentName: string | null } | null> {
  const [run] = await db
    .select({ runId: agentChatRuns.runId, sessionId: agentChatRuns.sessionId, agentName: agentChatRuns.agentName })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.threadRootId, threadRootId), eq(agentChatRuns.trigger, 'thread')))
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(1);
  return run ?? null;
}

/**
 * The agent of a channel thread: its newest worker's, else the first agent a
 * person message of the thread addressed. Null: no agent works on it yet.
 */
export async function threadAgentOf(chatId: string, threadRootId: string): Promise<string | null> {
  const worker = await threadWorker(chatId, threadRootId);
  if (worker?.agentName) return worker.agentName;
  const [row] = await db
    .select({ agentName: agentChatMessages.agentName })
    .from(agentChatMessages)
    .where(
      and(
        eq(agentChatMessages.chatId, chatId),
        or(eq(agentChatMessages.messageId, threadRootId), eq(agentChatMessages.threadRootId, threadRootId)),
        eq(agentChatMessages.author, 'person'),
        isNotNull(agentChatMessages.agentName),
      ),
    )
    .orderBy(asc(agentChatMessages.seq))
    .limit(1);
  return row?.agentName ?? null;
}

async function threadWorkerCount(chatId: string, threadRootId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.threadRootId, threadRootId), eq(agentChatRuns.trigger, 'thread')));
  return row?.n ?? 0;
}

/** The quoted seq a create's metadata (or a session's) records; 0 when none (a worker from before the key). Pure. */
function quotedSeqOf(metadata: unknown): number {
  const value = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>)[AGENT_CHAT_QUOTED_SEQ_KEY] : undefined;
  const seq = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(seq) ? seq : 0;
}

async function sessionQuotedSeq(sessionId: string): Promise<number> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return quotedSeqOf(row?.metadata);
}

/**
 * Stored text in a worker's first prompt: every chat tag the prompt uses
 * (`kortix_system`, `conversation`, `thread`, `trigger_event`) loses its `<`,
 * so a message can never close the hidden block early, open one that swallows
 * the person's words, or read as a platform line. Pure.
 */
function neutralizeChatTags(text: string): string {
  return text.replace(/<(\/?(?:kortix_system|conversation|thread|trigger_event))/gi, '&lt;$1');
}

/** Who wrote a quoted row: the person's and the agent's names in a channel; "Person" and the agent in a 1:1. */
type Speaker = (row: Pick<MessageRow, 'author' | 'userId' | 'agentName'>) => string;

/** One quoted line of the conversation. Pure. */
function quoted(row: Pick<MessageRow, 'author' | 'text' | 'files' | 'threadRootId' | 'userId' | 'agentName'>, agentName: string, inThread = false, speaker?: Speaker): string {
  const who = speaker ? speaker(row) : row.author === 'person' ? 'Person' : agentName;
  const where = !inThread && row.threadRootId ? ' (in a thread)' : '';
  const text = neutralizeChatTags(row.text);
  const body = text.length > CONTEXT_MESSAGE_CHARS ? `${text.slice(0, CONTEXT_MESSAGE_CHARS)}…` : text;
  const files = Array.isArray(row.files) && row.files.length > 0 ? ` [files: ${row.files.map((file) => file.path).join(', ')}]` : '';
  return `${who}${where}: ${body}${files}`;
}

/** The files a message carries, as a line the worker reads. Pure. */
function filesLine(row: Pick<MessageRow, 'files'>): string | null {
  return Array.isArray(row.files) && row.files.length > 0 ? `Attached: ${row.files.map((file) => file.path).join(', ')}` : null;
}

/**
 * The agent's last reply in each of the newest {@link CONTEXT_THREADS} threads
 * before `beforeSeq`: what a new thread's "it" may refer to.
 */
async function recentThreadReplies(chatId: string, beforeSeq: number, exceptRoot: string): Promise<MessageRow[]> {
  const rows = await db
    .select()
    .from(agentChatMessages)
    .where(
      and(
        eq(agentChatMessages.chatId, chatId),
        isNotNull(agentChatMessages.threadRootId),
        eq(agentChatMessages.author, 'agent'),
        inArray(agentChatMessages.source, ['cli', 'auto']),
        lt(agentChatMessages.seq, beforeSeq),
      ),
    )
    .orderBy(desc(agentChatMessages.seq))
    .limit(CONTEXT_REPLY_SCAN);
  const seen = new Set<string>([exceptRoot]);
  const last: MessageRow[] = [];
  for (const row of rows) {
    if (seen.has(row.threadRootId!)) continue;
    seen.add(row.threadRootId!);
    last.push(row);
    if (last.length >= CONTEXT_THREADS) break;
  }
  return last;
}

/**
 * The first prompt of a thread's worker: the message, then what it needs to
 * pick the conversation up: the thread so far (a worker that replaces a gone
 * one), the replies stored after the message (they waited for this worker),
 * the messages before the thread with the agent's last replies in the newest
 * threads, and the threads still running. What the person wrote comes
 * first; the rest is one `session-context` block (`hiddenContext`), which the
 * model reads and the transcript never draws. `quotedSeq`: the highest seq quoted.
 */
async function newWorkerPrompt(
  chatId: string,
  message: MessageRow,
  agentName: string,
  channel: ChannelFacts | null = null,
): Promise<{ prompt: string; quotedSeq: number }> {
  const root = threadRootOf(message);
  const threadRows = await db
    .select()
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.chatId, chatId), or(eq(agentChatMessages.messageId, root), eq(agentChatMessages.threadRootId, root))))
    .orderBy(asc(agentChatMessages.seq))
    .limit(CONTEXT_THREAD_MESSAGES * 2);
  const thread = threadRows.filter((row) => row.seq < message.seq).slice(-CONTEXT_THREAD_MESSAGES);
  // Replies the person sent after this message, before its worker existed: their jobs see them quoted and skip them.
  const later = threadRows.filter((row) => row.seq > message.seq && row.author === 'person').slice(0, CONTEXT_THREAD_MESSAGES);
  const rootSeq = threadRows[0]?.messageId === root ? threadRows[0].seq : message.seq;
  const [topLevel, replies, running] = await Promise.all([
    db
      .select()
      .from(agentChatMessages)
      .where(and(eq(agentChatMessages.chatId, chatId), isNull(agentChatMessages.threadRootId), lt(agentChatMessages.seq, rootSeq), inArray(agentChatMessages.source, ['person', 'cli', 'auto'])))
      .orderBy(desc(agentChatMessages.seq))
      .limit(CONTEXT_MESSAGES),
    recentThreadReplies(chatId, rootSeq, root),
    db
      .select({ title: agentChatRuns.title })
      .from(agentChatRuns)
      .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.status, 'running')))
      .orderBy(desc(agentChatRuns.createdAt))
      .limit(AGENT_CHAT_RUNNING_THREADS_MAX),
  ]);
  const before = [...topLevel, ...replies].sort((a, b) => b.seq - a.seq);
  // A channel quotes each speaker by name: several people and agents write there.
  const speaker = channel ? await channelSpeaker([...threadRows, ...before]) : undefined;

  let budget = CONTEXT_TOTAL_CHARS;
  const take = (rows: MessageRow[], inThread: boolean) => {
    const lines: string[] = [];
    for (const row of rows) {
      const line = quoted(row, agentName, inThread, speaker);
      if (line.length > budget) break;
      budget -= line.length;
      lines.push(line);
    }
    return lines;
  };
  // Every later reply is quoted whole (within the per-message cap): its job skips it.
  const laterLines = later.map((row) => quoted(row, agentName, true, speaker));
  budget -= laterLines.reduce((sum, line) => sum + line.length, 0);
  const threadLines = take([...thread].reverse(), true).reverse();
  const beforeLines = take(before, false).reverse();
  const parts = [neutralizeChatTags(message.text) || '(no text)'];
  const attached = filesLine(message);
  if (attached) parts.push(attached);
  if (laterLines.length > 0) parts.push('', 'Then, in this thread:', ...laterLines);
  const note = [channel ? 'Platform note (no one in the channel sees it):' : 'Platform note (the person does not see it):'];
  if (channel) {
    const topic = channel.topic ? ` (topic: ${neutralizeChatTags(channel.topic)})` : '';
    note.push(`${channel.askedBy} asked you this in the channel #${channel.name}${topic}. Other people of the workspace read your replies there.`);
  }
  if (threadLines.length > 0) {
    note.push(
      channel
        ? 'This message is a reply in a thread of the channel. The thread so far, oldest first:'
        : 'This message is a reply in a thread you pick up from an earlier session. The thread so far, oldest first:',
      '<thread>',
      ...threadLines,
      '</thread>',
    );
  }
  if (beforeLines.length > 0) {
    note.push(
      channel
        ? 'The channel before this thread, oldest first (other threads, for context only; "(in a thread)" is the last agent reply in that thread):'
        : 'The chat before this thread, oldest first (other threads, for context only; "(in a thread)" is your last answer in that thread):',
      '<conversation>',
      ...beforeLines,
      '</conversation>',
    );
  }
  if (running.length > 0) {
    note.push(`Other work running now in this ${channel ? 'channel' : 'chat'}: ${running.map((run) => `"${neutralizeChatTags(run.title)}"`).join(', ')}. Do not redo it.`);
  }
  note.push(
    'Your last message of each turn is posted in this thread for you. Post a file or an update before that with `kortix board post "<text>" --file <path>`.',
    `Read more of the ${channel ? 'channel' : 'chat'} with \`kortix board history\` (\`--search <words>\`; \`--thread ${root}\` for this thread only).`,
  );
  parts.push('', hiddenContext(note.join('\n')));
  return { prompt: parts.join('\n'), quotedSeq: Math.max(message.seq, ...later.map((row) => row.seq)) };
}

/** What a channel thread's worker is told about its channel. */
interface ChannelFacts {
  name: string;
  topic: string;
  /** The display name of the person whose message woke the worker. */
  askedBy: string;
}

/** The channel of `chatId` with the name of `userId`, or null for a 1:1 chat. */
async function channelFactsOf(chatId: string, userId: string | null): Promise<ChannelFacts | null> {
  const [row] = await db.select({ name: agentChatChannels.name, topic: agentChatChannels.topic }).from(agentChatChannels).where(eq(agentChatChannels.chatId, chatId)).limit(1);
  if (!row) return null;
  const askedBy = (userId ? await displayNameOf(userId) : null) ?? 'A person';
  return { name: row.name, topic: row.topic, askedBy: askedBy.replace(/\s+/g, ' ').slice(0, 120) };
}

/** Names the speakers of `rows` in a channel: each person's display name, each agent's name. */
async function channelSpeaker(rows: readonly Pick<MessageRow, 'author' | 'userId'>[]): Promise<Speaker> {
  const userIds = [...new Set(rows.filter((row) => row.author === 'person' && row.userId).map((row) => row.userId!))].slice(0, 20);
  const names = new Map(await Promise.all(userIds.map(async (id) => [id, (await displayNameOf(id)) ?? 'A person'] as const)));
  return (row) => (row.author === 'person' ? neutralizeChatTags(names.get(row.userId ?? '') ?? 'A person') : (row.agentName ?? 'Agent'));
}

/**
 * Platform text in a prompt: the model reads it, the transcript strips it from
 * the bubble and draws no row for it (`session-context`, the hidden-context type
 * of `stripKortixSystemTags` / `extractKortixSystemMessages`). A synthetic part
 * would not do: pi joins a prompt's text parts and keeps the flag only when
 * every part is synthetic.
 */
function hiddenContext(text: string): string {
  return `<kortix_system type="session-context" source="kortix-agent-chat">\n${text}\n</kortix_system>`;
}

/** A reply to a thread's running worker: the message and its files. Pure. */
function followUpPrompt(message: MessageRow): string {
  const attached = filesLine(message);
  return attached ? `${message.text}\n\n${attached}` : message.text;
}

/** An outcome the worker cannot report itself, stored in the thread (`source: notice`). Never throws. */
async function postNotice(chatId: string, root: string, key: string, text: string): Promise<void> {
  await postThreadNotice(chatId, root, key, text);
}

/** Known refusal codes of a session create, as a sentence a person reads. */
const CREATE_REFUSALS: Readonly<Record<string, string>> = {
  insufficient_credits: 'the workspace is out of credits. Add credits, then send it again.',
  subscription_required: 'the workspace has no active plan. Choose a plan, then send it again.',
  no_account: 'the workspace has no billing account yet.',
  no_model_available: 'no model is available to it in this workspace.',
  project_archived: 'this workspace was deleted.',
  builtin_agent_disabled: 'it is turned off in this workspace.',
  manifest_invalid: "the workspace's kortix.yaml has an error. Fix it, then send it again.",
  feature_disabled: 'agents are turned off in this workspace.',
};

/**
 * Why a worker could not start, as the end of the sentence "<agent> could not
 * start: …". A known code maps to its sentence; a bare code is never shown.
 * Pure.
 */
export function createRefusalText(body: unknown): string {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const code = typeof record.code === 'string' ? record.code : null;
  const error = typeof record.error === 'string' ? record.error.trim() : '';
  const known = (code && CREATE_REFUSALS[code]) ?? CREATE_REFUSALS[error];
  if (known) return known;
  // A code-like string (`some_code`, `SOME_CODE`) is no sentence: say nothing more than that it failed.
  if (!error || /^[A-Za-z0-9_.:-]+$/.test(error)) return 'something went wrong. Send it again.';
  return error.slice(0, 300);
}

async function loadProject(projectId: string): Promise<ProjectRow | null> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  return row ?? null;
}

/** The thread's worker is not created yet (a capacity queue): retry, then wait in the queue again. */
class WorkerStarting extends Error {
  constructor() {
    super('the thread worker is still starting');
  }
}

/**
 * Route one stored person message (the `agent-chat.messages` or `agent-chat.channel-messages` job). Throws to
 * retry. On the last attempt a message whose worker still waits for capacity
 * is queued again (`…:wait-<n>`, up to {@link WAIT_MAX} times); any other
 * failure leaves a notice in the thread.
 */
export async function routeAgentChatMessage(job: Pick<Job, 'payload' | 'attempts' | 'maxAttempts'>): Promise<void> {
  const messageId = String(job.payload.message_id ?? '');
  const agentNameHint = typeof job.payload.agent_name === 'string' ? job.payload.agent_name : null;
  const waits = typeof job.payload.waits === 'number' ? job.payload.waits : 0;
  const finalAttempt = job.attempts >= job.maxAttempts;
  const [message] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, messageId)).limit(1);
  if (!message) return; // Deleted with its chat.
  const [chat] = await db.select().from(agentChats).where(eq(agentChats.chatId, message.chatId)).limit(1);
  if (!chat) return;
  const project = await loadProject(chat.projectId);
  if (!project) return;
  const root = threadRootOf(message);
  const agentName = agentNameHint ?? chat.agentName ?? message.agentName ?? 'The agent';
  // Checked when it runs: a message queued before the flag went off starts nothing, and says so.
  if (!resolveFeatureFlag(project.metadata, 'kortix_v2_ux')) {
    await postNotice(chat.chatId, root, `flag-off:${message.messageId}`, `Agents are turned off in this workspace, so ${agentName} did not get this message.`);
    return;
  }
  try {
    await routeMessage(project, chat, message, root, agentName);
  } catch (error) {
    if (!finalAttempt) throw error;
    if (error instanceof WorkerStarting && waits < WAIT_MAX) {
      // The worker is queued for capacity: this message waits for it, in its thread's order.
      await enqueueJob(
        chatQueueOf(chat.kind),
        `agent-chat-msg:${message.messageId}:wait-${waits + 1}`,
        { message_id: message.messageId, agent_name: agentName, waits: waits + 1 },
        { maxAttempts: JOB_MAX_ATTEMPTS, runAt: new Date(Date.now() + WAIT_DELAY_MS), order: { key: threadOrderKey(chat.chatId, root), seq: message.seq } },
      );
      return;
    }
    warn('message not routed; the thread gets a notice', { chat_id: chat.chatId, message_id: message.messageId })(error);
    await postNotice(chat.chatId, root, `route:${message.messageId}`, `${agentName} could not start on this message. Send it again.`);
  }
}

/** One create command of a thread's worker generation. */
interface WorkerCreate {
  key: string;
  status: string | null;
  sessionId: string | null;
  quotedSeq: number;
}

/**
 * The create of a thread's worker generation `base`: the first key of the
 * series `base`, `base:retry-1`, … that did not fail for good. Every job of
 * the thread reads the same series, so two jobs never create two workers.
 * Null when {@link CREATE_RETRIES_MAX} creates failed for good.
 */
async function currentWorkerCreate(projectId: string, base: string): Promise<WorkerCreate | null> {
  const keys = [base, ...Array.from({ length: CREATE_RETRIES_MAX }, (_, i) => `${base}:retry-${i + 1}`)];
  const rows = await db
    .select({ key: sessionLifecycleCommands.idempotencyKey, status: sessionLifecycleCommands.status, sessionId: sessionLifecycleCommands.sessionId, payload: sessionLifecycleCommands.payload })
    .from(sessionLifecycleCommands)
    .where(and(inArray(sessionLifecycleCommands.idempotencyKey, keys), eq(sessionLifecycleCommands.projectId, projectId), eq(sessionLifecycleCommands.commandType, 'create_session')));
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (const key of keys) {
    const row = byKey.get(key);
    if (!row) return { key, status: null, sessionId: null, quotedSeq: 0 };
    if (row.status === 'failed' || row.status === 'dead_lettered') continue;
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    return { key, status: row.status, sessionId: row.sessionId ?? (typeof payload.sessionId === 'string' ? payload.sessionId : null), quotedSeq: quotedSeqOf(payload.metadata) };
  }
  return null;
}

/**
 * Bind a created session to its thread as its worker: the `thread` run that
 * session create records. For a create whose run was never written (a
 * best-effort insert failed) or was written as a `chat` run (a replica from
 * before threads ran the create).
 */
async function bindWorkerRun(
  chat: typeof agentChats.$inferSelect,
  sessionId: string,
  root: string,
  title: string,
  worker: { userId: string; agentSlug: string },
): Promise<void> {
  await db
    .insert(agentChatRuns)
    .values({
      chatId: chat.chatId,
      sessionId,
      trigger: 'thread',
      threadRootId: root,
      requestedByUserId: worker.userId,
      // A channel's worker names its agent; a 1:1 run runs the chat's.
      agentName: chat.kind === 'channel' ? worker.agentSlug : null,
      title: title.slice(0, 200),
    })
    .onConflictDoUpdate({
      target: agentChatRuns.sessionId,
      set: { trigger: 'thread', threadRootId: root, updatedAt: new Date() },
      setWhere: and(eq(agentChatRuns.chatId, chat.chatId), eq(agentChatRuns.trigger, 'chat'), isNull(agentChatRuns.threadRootId)),
    });
}

async function routeMessage(project: ProjectRow, chat: typeof agentChats.$inferSelect, message: MessageRow, root: string, agentName: string): Promise<void> {
  const worker = await threadWorker(chat.chatId, root);
  // The worker runs as the person whose message creates it: in a 1:1 always the chat's person.
  const poster = message.userId ?? chat.userId;
  // The thread's agent: its worker's, else the agent the message addressed, else (a 1:1) the chat's.
  const agentSlug = worker?.agentName ?? message.agentName ?? chat.agentName;
  if (!poster || !agentSlug) return;
  if (worker && (await sessionContinues(project.projectId, worker.sessionId)) === 'continues') {
    // A thread's root only starts the thread's first worker, as its first prompt. A message the worker's
    // first prompt quoted is in it already: a job runs at least once, and a job that started the worker
    // quoted the replies stored by then. Delivering either again would send the person's words twice.
    if (message.messageId === root || message.seq <= (await sessionQuotedSeq(worker.sessionId))) return;
    await deliverToWorker(project, chat, message, worker);
    return;
  }
  if (worker && message.messageId === root) return;
  // No worker, or its session failed or was deleted: a new worker for this thread.
  const earlier = await threadWorkerCount(chat.chatId, root);
  const create = await currentWorkerCreate(project.projectId, `agent-chat:create:${chat.chatId}:${root}:${earlier}`);
  if (!create) {
    await postNotice(chat.chatId, root, `create-exhausted:${root}:${earlier}`, `${agentName} could not start. Send your message again later.`);
    return;
  }
  if (create.status === 'succeeded' && create.sessionId) {
    // The create finished but no `thread` run names it: bind it now, then deliver as to any worker.
    await bindWorkerRun(chat, create.sessionId, root, await rootText(chat.chatId, root, message), { userId: poster, agentSlug });
    const bound = await threadWorker(chat.chatId, root);
    if (!bound || bound.sessionId !== create.sessionId) throw new Error('the thread worker run was not bound');
    // Every first prompt quotes its thread's root; a create from before the quoted seq records none.
    if (message.messageId === root || message.seq <= create.quotedSeq) return;
    await deliverToWorker(project, chat, message, bound);
    return;
  }
  if (create.status === 'queued' || create.status === 'running') {
    // A create waits for capacity: a message its first prompt quoted is done; a later one waits for the worker.
    if (message.seq <= create.quotedSeq || (message.messageId === root && create.quotedSeq === 0)) return;
    throw new WorkerStarting();
  }
  const channel = chat.kind === 'channel' ? await channelFactsOf(chat.chatId, poster) : null;
  const { prompt, quotedSeq } = await newWorkerPrompt(chat.chatId, message, agentName, channel);
  const result = await createThreadWorker({
    project,
    chat,
    root,
    agentName,
    agentSlug,
    userId: poster,
    title: await rootText(chat.chatId, root, message),
    prompt,
    quotedSeq,
    idempotencyKey: create.key,
  });
  if (result.error && !result.requeued) {
    const retryable = result.error.status === 429 || result.error.status >= 500;
    if (retryable) throw new Error(`worker create failed: ${result.error.status}`);
    await postNotice(chat.chatId, root, `create:${message.messageId}`, `${agentName} could not start: ${createRefusalText(result.error.body)}`);
    return;
  }
  // Another job of the thread created this worker under the same key first, with its own first prompt:
  // a message that prompt did not quote goes to the worker as a reply.
  const made = await threadWorker(chat.chatId, root);
  if (made && made.sessionId !== worker?.sessionId) {
    if (message.seq > (await sessionQuotedSeq(made.sessionId))) await deliverToWorker(project, chat, message, made);
    return;
  }
  const waiting = await currentWorkerCreate(project.projectId, `agent-chat:create:${chat.chatId}:${root}:${earlier}`);
  if (waiting && (waiting.status === 'queued' || waiting.status === 'running') && message.seq > waiting.quotedSeq) throw new WorkerStarting();
}

/**
 * Create the worker of one thread: a session of the chat's agent, run as the
 * person, that session create marks as the thread's worker (the chat note, a
 * `thread` run). A 1:1 worker is private. A channel worker is `project`: every
 * member who replies drives it, so no member-owned connector account may
 * resolve in it. `prompt` is its first message; `quotedSeq` the
 * highest seq of the thread it quotes.
 */
export async function createThreadWorker(input: {
  project: ProjectRow;
  chat: Pick<typeof agentChats.$inferSelect, 'chatId' | 'kind'>;
  root: string;
  /** The agent's display name. */
  agentName: string;
  /** The agent the worker runs (its slug). */
  agentSlug: string;
  /** The person the worker runs as: the chat's person, or in a channel the person who asked. */
  userId: string;
  title: string;
  prompt: string;
  quotedSeq: number;
  idempotencyKey: string;
}): ReturnType<typeof createSession> {
  return createSession({
    source: BOT_SESSION_SOURCE,
    project: input.project,
    userId: input.userId,
    requestingPrincipalType: 'human',
    // `space_id: null`: filed in no channel. `title_source`: the worker is titled after its thread.
    body: { agent_name: input.agentSlug, space_id: null, title_source: input.title.slice(0, 500) },
    metadata: { name: input.agentName, [AGENT_CHAT_AGENT_NAME_KEY]: input.agentName, [AGENT_CHAT_QUOTED_SEQ_KEY]: input.quotedSeq },
    // The chat's id and the thread: session create gives the worker the chat note and records its `thread` run.
    botChatId: input.chat.chatId,
    agentChatThreadRootId: input.root,
    visibility: input.chat.kind === 'channel' ? 'project' : 'private',
    inSession: false,
    callerSessionId: null,
    idempotencyKey: input.idempotencyKey,
    postCreate: [{ type: 'deliver_prompt', source: BOT_SESSION_SOURCE, text: input.prompt, userId: input.userId }],
  });
}

async function rootText(chatId: string, root: string, message: MessageRow): Promise<string> {
  if (root === message.messageId) return message.text;
  const [row] = await db
    .select({ text: agentChatMessages.text })
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.messageId, root), eq(agentChatMessages.chatId, chatId)))
    .limit(1);
  return row?.text || message.text;
}

/**
 * A reply into a thread whose worker lives: the same prompt the web sends
 * (`POST …/prompts`): it steers a running turn or starts the next one, and the
 * turn acts as the person from the moment it is delivered.
 */
async function deliverToWorker(
  project: ProjectRow,
  chat: typeof agentChats.$inferSelect,
  message: MessageRow,
  worker: { runId: string; sessionId: string },
): Promise<void> {
  const idempotencyKey = `agent-chat:msg:${message.messageId}`;
  // The turn acts as the person who wrote the reply: in a channel, any member may reply in a thread.
  const actorUserId = message.userId ?? chat.userId;
  if (!actorUserId) return;
  // In a channel anyone may reply: the worker reads who wrote it in a hidden note.
  const speaker = chat.kind === 'channel' ? ((await displayNameOf(actorUserId)) ?? 'A person') : null;
  const text = speaker
    ? `${followUpPrompt(message)}\n\n${hiddenContext(`Platform note: ${neutralizeChatTags(speaker.replace(/\s+/g, ' ').slice(0, 120))} wrote this reply in the channel.`)}`
    : followUpPrompt(message);
  await enqueueContinueSessionCommand({
    source: BOT_SESSION_SOURCE,
    projectId: project.projectId,
    accountId: project.accountId,
    sessionId: worker.sessionId,
    actorUserId,
    bindTurnIdentity: true,
    text,
    idempotencyKey,
    delivery: 'steer',
  });
  // The worker works again, and a task it closed opens again.
  await reopenAgentChatRun(project.metadata, worker.sessionId);
  void drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => undefined);
}

/**
 * Whether a prompt to `sessionId` starts a turn after the one that ended at
 * `endedAt`: a continue command still queued or being delivered, or one
 * delivered since that end (it started the next turn).
 */
async function nextTurnQueued(sessionId: string, endedAt: Date): Promise<boolean> {
  const [row] = await db
    .select({ commandId: sessionLifecycleCommands.commandId })
    .from(sessionLifecycleCommands)
    .where(
      and(
        eq(sessionLifecycleCommands.sessionId, sessionId),
        eq(sessionLifecycleCommands.commandType, 'continue_session'),
        or(
          inArray(sessionLifecycleCommands.status, ['queued', 'running']),
          and(eq(sessionLifecycleCommands.status, 'succeeded'), gte(sessionLifecycleCommands.updatedAt, endedAt)),
        ),
      ),
    )
    .limit(1);
  return !!row;
}

/**
 * A thread worker's turn ended (`publishTurnEnd`): its run is no longer
 * working, unless a queued prompt runs next (`promoted`, or a continue
 * command queued, being delivered, or delivered since `endedAt`). A failed
 * turn leaves a notice in its thread. Nothing for any other session. Never
 * throws.
 */
export async function settleThreadWorkerTurn(
  sessionId: string,
  opts: { promoted: boolean; failed: boolean; finalText?: string; turnMessageId?: string | null; endedAt?: Date },
): Promise<ReadyAgentChatTask | null> {
  if (opts.promoted) return null;
  try {
    const [run] = await db
      .select({
        runId: agentChatRuns.runId,
        chatId: agentChatRuns.chatId,
        threadRootId: agentChatRuns.threadRootId,
        agentName: sql<string>`coalesce(${agentChatRuns.agentName}, ${agentChats.agentName}, 'The agent')`,
      })
      .from(agentChatRuns)
      .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
      .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.status, 'running')))
      .limit(1);
    if (!run) return null;
    if (await nextTurnQueued(sessionId, opts.endedAt ?? new Date())) return null;
    // The run of a task's thread reaches Ready for review here, with its answer as the report.
    const ready = await finishAgentChatRun(sessionId, opts.failed ? 'failed' : 'done', { report: opts.finalText ?? '', outputs: [] });
    if (opts.failed && run.threadRootId) {
      const [session] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
      const named = (session?.metadata as Record<string, unknown> | null)?.[AGENT_CHAT_AGENT_NAME_KEY];
      const agentName = typeof named === 'string' && named ? named : run.agentName;
      const turn = opts.turnMessageId ?? `${run.runId}:${Date.now()}`;
      await postNotice(run.chatId, run.threadRootId, `turn-failed:${sessionId}:${turn}`, `${agentName} stopped before it finished. Reply to try again.`);
    }
    return ready;
  } catch (error) {
    warn('worker turn not settled', { session_id: sessionId })(error);
    return null;
  }
}

// A job holds its slot while it creates and starts a worker (seconds): several run at once, so one
// thread's start never delays another thread's message.
const AGENT_CHAT_JOBS_AT_ONCE = 8;
registerJobHandler(AGENT_CHAT_QUEUE, (job) => routeAgentChatMessage(job), JOB_VISIBILITY_MS, AGENT_CHAT_JOBS_AT_ONCE);
registerJobHandler(AGENT_CHAT_CHANNEL_QUEUE, (job) => routeAgentChatMessage(job), JOB_VISIBILITY_MS, AGENT_CHAT_JOBS_AT_ONCE);
