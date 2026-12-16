/**
 * Channels on the Board (flag `kortix_v2_ux`, contract `@kortix/api-contract`
 * board.ts). A channel is an `agent_chats` row with `kind = 'channel'` and no
 * agent or person of its own: `agent_chat_channels` names it, and
 * `agent_chat_members` lists the agents it can wake. Its messages, threads and
 * workers are the decoupled store of the Agent 1:1 (threads.ts,
 * `.agents/skills/kortix-bot/references/decoupled-chat.md`):
 *
 * - Every message is stored first.
 * - A message that addresses an agent of the channel (`agent_name`, else the
 *   first `@name` in its text) starts a worker of that agent for its thread,
 *   run as the person who posted it. A new thread that addresses no agent goes
 *   to the channel's lead agent: the first agent of its list the poster may
 *   use. A reply in a thread with an agent reaches that agent. A reply that
 *   addresses no agent in a thread without one, and any message in a channel
 *   with no agents, wake nothing.
 * - One agent per thread: an explicit other agent is `409 board_thread_agent`.
 *
 * Access (v0, no new permission system): the route admits a workspace member
 * who may read session content, the leaf the 1:1 messages ask. Waking an
 * agent, and listing one on a channel, needs the right to use it (the agent
 * gate of `usableAgentBotSlugs`, the check of the 1:1 post). An agent
 * credential gets `403 operation_not_for_agents` from the agent gate first;
 * any other session credential `403 board_forbidden` (routes/board.ts).
 */
import type {
  BoardChannel,
  BoardChannelCreateInput,
  BoardChannelUpdateInput,
  BoardChannelWorker,
  BotMessage,
  BotMessagesQuery,
  BotMessagesResponse,
  PostChannelMessageBody,
} from '@kortix/api-contract';
import { BOARD_LIMITS } from '@kortix/api-contract';
import { agentChatChannels, agentChatMembers, agentChatMessages, agentChatRuns, agentChats } from '@kortix/db/schema';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { isUuid } from '../../../shared/validate';
import type { ProjectRow } from '../serializers';
import { listChatMessages } from './messages';
import { loadBotRoster, type BotAgent } from './roster';
import { usableAgentBotSlugs } from './service';
import { postChannelPersonMessage, threadAgentOf } from './threads';
import type { BotActor } from './types';

export type BoardErrorCode =
  | 'board_forbidden'
  | 'board_invalid'
  | 'board_agent_forbidden'
  | 'board_channel_not_found'
  | 'board_channel_name_taken'
  | 'board_thread_agent';

/** A refusal the board routes answer as `{ error, code }` with `status`. */
export class BoardError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: BoardErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new BoardError(404, 'board_channel_not_found', 'Channel not found.');
const invalid = (message: string) => new BoardError(400, 'board_invalid', message);

/** Workers a channel lists: every running one, then the newest finished. */
const WORKERS_LISTED = 50;

/** A person only: a session credential never reads or posts a channel. */
function personOnly(actor: BotActor): void {
  if (actor.sessionBound) throw new BoardError(403, 'board_forbidden', 'A session credential cannot read or post a channel.');
}

/** The first `@name` of `text` that names one of `agents` (case-insensitive), or null. Pure. */
export function mentionedAgent(text: string, agents: readonly string[]): string | null {
  const byLower = new Map(agents.map((agent) => [agent.toLowerCase(), agent]));
  for (const match of text.matchAll(/(?:^|[^A-Za-z0-9_@.-])@([A-Za-z0-9][A-Za-z0-9_.-]*)/g)) {
    const name = match[1]!.replace(/[.-]+$/, '').toLowerCase();
    const agent = byLower.get(name);
    if (agent) return agent;
  }
  return null;
}

/** The roster's agent for `name`, matched case-insensitively. */
function rosterAgent(bots: readonly BotAgent[], name: string): BotAgent | null {
  const wanted = name.trim().toLowerCase();
  return bots.find((bot) => bot.slug.toLowerCase() === wanted) ?? null;
}

/**
 * The agents of `names` as roster slugs, deduplicated. `400 board_invalid`,
 * with one message, for a name that is no agent and for one the caller may not
 * use: the answer never tells a hidden agent from a missing one. `keep`: slugs
 * already listed, which need no check.
 */
async function checkedAgents(project: ProjectRow, actor: BotActor, names: readonly string[], keep: ReadonlySet<string> = new Set()): Promise<string[]> {
  if (names.length === 0) return [];
  const roster = await loadBotRoster(project);
  const unavailable = (name: string) => invalid(`No agent named ${name.slice(0, 80)} is available to you in this workspace.`);
  const slugs: string[] = [];
  // The name as the caller wrote it: the refusal echoes it, never the roster's spelling.
  const asWritten = new Map<string, string>();
  for (const name of names) {
    const agent = rosterAgent(roster.bots, name);
    if (!agent) throw unavailable(name);
    if (!slugs.includes(agent.slug)) slugs.push(agent.slug);
    if (!asWritten.has(agent.slug)) asWritten.set(agent.slug, name);
  }
  const added = slugs.filter((slug) => !keep.has(slug));
  if (added.length > 0) {
    const usable = await usableAgentBotSlugs(project, actor);
    const refused = added.find((slug) => !usable.has(slug));
    if (refused) throw unavailable(asWritten.get(refused) ?? refused);
  }
  return slugs;
}

interface ChannelRow {
  chatId: string;
  projectId: string;
  name: string;
  topic: string;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const channelColumns = {
  chatId: agentChats.chatId,
  projectId: agentChats.projectId,
  name: agentChatChannels.name,
  topic: agentChatChannels.topic,
  createdByUserId: agentChatChannels.createdByUserId,
  createdAt: agentChatChannels.createdAt,
  updatedAt: agentChatChannels.updatedAt,
};

/** One channel of the workspace, or `404 board_channel_not_found`. */
async function channelOf(project: ProjectRow, channelId: string): Promise<ChannelRow> {
  if (!isUuid(channelId)) throw notFound();
  const [row] = await db
    .select(channelColumns)
    .from(agentChats)
    .innerJoin(agentChatChannels, eq(agentChatChannels.chatId, agentChats.chatId))
    .where(and(eq(agentChats.chatId, channelId), eq(agentChats.projectId, project.projectId), eq(agentChats.kind, 'channel')))
    .limit(1);
  if (!row) throw notFound();
  return row;
}

/**
 * New member rows that keep the order the caller gave: each one a millisecond
 * after the one before, so {@link membersOf} (by `created_at`) reads them back
 * in that order and the first is the lead agent. One insert alone stamps every
 * row with the same `now()`. Pure, apart from the clock.
 */
function membersInOrder(agents: readonly string[]): Array<{ agentName: string; createdAt: Date }> {
  const now = Date.now();
  return agents.map((agentName, index) => ({ agentName, createdAt: new Date(now + index) }));
}

/** The agents of each channel, in the order they were added. */
async function membersOf(chatIds: readonly string[]): Promise<Map<string, string[]>> {
  const members = new Map<string, string[]>(chatIds.map((id) => [id, []]));
  if (chatIds.length === 0) return members;
  const rows = await db
    .select({ chatId: agentChatMembers.chatId, agentName: agentChatMembers.agentName })
    .from(agentChatMembers)
    .where(inArray(agentChatMembers.chatId, [...chatIds]))
    .orderBy(asc(agentChatMembers.createdAt), asc(agentChatMembers.agentName));
  for (const row of rows) members.get(row.chatId)?.push(row.agentName);
  return members;
}

type LastMessage = BoardChannel['last_message'];

function serializeChannel(row: ChannelRow, agents: string[], last: LastMessage): BoardChannel {
  return {
    channel_id: row.chatId,
    project_id: row.projectId,
    name: row.name,
    topic: row.topic,
    agents,
    created_by_user_id: row.createdByUserId,
    last_message: last,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** The newest message of each channel: the row at its chat's `last_message_seq`. */
const lastMessageJoin = and(eq(agentChatMessages.chatId, agentChats.chatId), eq(agentChatMessages.seq, agentChats.lastMessageSeq));

function lastOf(row: { text: string | null; at: Date | null; author: string | null; agentName: string | null }): LastMessage {
  if (row.text === null || row.at === null) return null;
  return { text: row.text.slice(0, 500), at: row.at.toISOString(), author: row.author === 'person' ? 'person' : 'agent', agent_name: row.agentName };
}

/** The workspace's channels, newest activity first (`GET …/board/channels`). */
export async function listBoardChannels(project: ProjectRow, actor: BotActor): Promise<BoardChannel[]> {
  personOnly(actor);
  const rows = await db
    .select({
      ...channelColumns,
      text: agentChatMessages.text,
      at: agentChatMessages.createdAt,
      author: agentChatMessages.author,
      agentName: agentChatMessages.agentName,
    })
    .from(agentChats)
    .innerJoin(agentChatChannels, eq(agentChatChannels.chatId, agentChats.chatId))
    .leftJoin(agentChatMessages, lastMessageJoin)
    .where(and(eq(agentChats.projectId, project.projectId), eq(agentChats.kind, 'channel')))
    .orderBy(desc(sql`coalesce(${agentChatMessages.createdAt}, ${agentChatChannels.createdAt})`), asc(agentChatChannels.name))
    .limit(BOARD_LIMITS.list_max);
  const members = await membersOf(rows.map((row) => row.chatId));
  return rows.map((row) => serializeChannel(row, members.get(row.chatId) ?? [], lastOf(row)));
}

/** One channel with its newest message (`GET …/board/channels/:channelId`). */
export async function getBoardChannel(project: ProjectRow, actor: BotActor, channelId: string): Promise<BoardChannel> {
  personOnly(actor);
  const row = await channelOf(project, channelId);
  const [members, [last]] = await Promise.all([
    membersOf([row.chatId]),
    db
      .select({ text: agentChatMessages.text, at: agentChatMessages.createdAt, author: agentChatMessages.author, agentName: agentChatMessages.agentName })
      .from(agentChats)
      .innerJoin(agentChatMessages, lastMessageJoin)
      .where(eq(agentChats.chatId, row.chatId))
      .limit(1),
  ]);
  return serializeChannel(row, members.get(row.chatId) ?? [], last ? lastOf(last) : null);
}

const isUniqueViolation = (error: unknown) => {
  const record = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return record?.code === '23505' || record?.cause?.code === '23505';
};

/**
 * A new channel (`POST …/board/channels`). `409 board_channel_name_taken` when
 * the workspace has a channel of that name; `400 board_invalid` for an agent
 * that does not exist or that the caller may not use (one answer for both).
 */
export async function createBoardChannel(project: ProjectRow, actor: BotActor, input: BoardChannelCreateInput): Promise<BoardChannel> {
  personOnly(actor);
  const agents = await checkedAgents(project, actor, input.agents ?? []);
  const taken = () => new BoardError(409, 'board_channel_name_taken', `A channel named #${input.name} exists in this workspace.`);
  const [existing] = await db
    .select({ chatId: agentChatChannels.chatId })
    .from(agentChatChannels)
    .where(and(eq(agentChatChannels.projectId, project.projectId), eq(agentChatChannels.name, input.name)))
    .limit(1);
  if (existing) throw taken();
  let chatId: string;
  try {
    chatId = await db.transaction(async (tx) => {
      const [chat] = await tx
        .insert(agentChats)
        .values({ projectId: project.projectId, kind: 'channel', agentName: null, userId: null })
        .returning({ chatId: agentChats.chatId });
      await tx.insert(agentChatChannels).values({ chatId: chat!.chatId, projectId: project.projectId, name: input.name, topic: input.topic ?? '', createdByUserId: actor.userId });
      if (agents.length > 0) {
        await tx.insert(agentChatMembers).values(membersInOrder(agents).map((row) => ({ ...row, chatId: chat!.chatId, addedByUserId: actor.userId })));
      }
      return chat!.chatId;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw taken();
    throw error;
  }
  return getBoardChannel(project, actor, chatId);
}

/**
 * Change a channel's topic, or replace its agents (`PATCH …/board/channels/:channelId`).
 * Each added agent must exist and be one the caller may use (else `400
 * board_invalid`, as on create); removing one needs nothing.
 */
export async function updateBoardChannel(project: ProjectRow, actor: BotActor, channelId: string, input: BoardChannelUpdateInput): Promise<BoardChannel> {
  personOnly(actor);
  const channel = await channelOf(project, channelId);
  const current = (await membersOf([channel.chatId])).get(channel.chatId) ?? [];
  const agents = input.agents ? await checkedAgents(project, actor, input.agents, new Set(current)) : null;
  await db.transaction(async (tx) => {
    await tx
      .update(agentChatChannels)
      .set({ ...(input.topic !== undefined ? { topic: input.topic } : {}), updatedAt: new Date() })
      .where(eq(agentChatChannels.chatId, channel.chatId));
    if (!agents) return;
    const removed = current.filter((name) => !agents.includes(name));
    const added = agents.filter((name) => !current.includes(name));
    if (removed.length > 0) {
      await tx.delete(agentChatMembers).where(and(eq(agentChatMembers.chatId, channel.chatId), inArray(agentChatMembers.agentName, removed)));
    }
    if (added.length > 0) {
      await tx
        .insert(agentChatMembers)
        .values(membersInOrder(added).map((row) => ({ ...row, chatId: channel.chatId, addedByUserId: actor.userId })))
        .onConflictDoNothing();
    }
  });
  return getBoardChannel(project, actor, channel.chatId);
}

/** One page of a channel's messages, oldest first (`GET …/board/channels/:channelId/messages`). */
export async function listBoardChannelMessages(project: ProjectRow, actor: BotActor, channelId: string, query: BotMessagesQuery): Promise<BotMessagesResponse> {
  personOnly(actor);
  const channel = await channelOf(project, channelId);
  return listChatMessages(channel.chatId, project.projectId, query);
}

/**
 * The channel's lead agent for `actor`: the first agent of the channel's list
 * (`members`, in the order they were added) that the caller may use. Null for
 * a channel with no agents (people only) and when the caller may use none of
 * them: the message is stored and wakes nothing.
 */
async function leadAgentOf(project: ProjectRow, actor: BotActor, members: readonly string[]): Promise<{ slug: string; name: string } | null> {
  if (members.length === 0) return null;
  const [roster, usable] = await Promise.all([loadBotRoster(project), usableAgentBotSlugs(project, actor)]);
  for (const name of members) {
    const bot = rosterAgent(roster.bots, name);
    if (bot && usable.has(bot.slug)) return { slug: bot.slug, name: bot.name };
  }
  return null;
}

/**
 * A person's message to a channel (`POST …/board/channels/:channelId/messages`).
 * The agent it wakes: the thread's agent for a reply in a thread that has one,
 * else `agent_name`, else the first `@name` of the text that names an agent of
 * the channel, else, for a new thread only, the channel's lead agent
 * ({@link leadAgentOf}). A reply that names no agent in a thread without one,
 * and a new thread in a channel with no agent the caller may use, wake nothing.
 * The caller must be allowed to use an agent they named (`403
 * board_agent_forbidden`); a reply that only follows its thread's agent, from a
 * caller who may not use it, is stored and wakes nothing.
 */
export async function postBoardChannelMessage(
  project: ProjectRow,
  actor: BotActor,
  channelId: string,
  body: PostChannelMessageBody,
): Promise<{ message: BotMessage; created: boolean }> {
  personOnly(actor);
  const channel = await channelOf(project, channelId);
  const members = (await membersOf([channel.chatId])).get(channel.chatId) ?? [];
  let explicit: string | null = null;
  if (body.agent_name) {
    explicit = members.find((name) => name.toLowerCase() === body.agent_name!.trim().toLowerCase()) ?? null;
    if (!explicit) throw invalid(`${body.agent_name.slice(0, 80)} is not an agent of #${channel.name}.`);
  }
  const threadAgent = body.thread_root_id && isUuid(body.thread_root_id) ? await threadAgentOf(channel.chatId, body.thread_root_id) : null;
  if (explicit && threadAgent && explicit !== threadAgent) {
    throw new BoardError(409, 'board_thread_agent', `${threadAgent} works on this thread. Start a new thread to ask ${explicit}.`);
  }
  const named = threadAgent ? explicit : (explicit ?? mentionedAgent(body.text, members));
  const wanted = threadAgent ?? named;
  let agent: { slug: string; name: string } | null = null;
  if (wanted) {
    const roster = await loadBotRoster(project);
    const bot = rosterAgent(roster.bots, wanted);
    const usable = bot ? await usableAgentBotSlugs(project, actor) : new Set<string>();
    if (bot && usable.has(bot.slug)) agent = { slug: bot.slug, name: bot.name };
    else if (named) {
      if (!bot) throw invalid(`No agent is named ${named.slice(0, 80)} in this workspace.`);
      throw new BoardError(403, 'board_agent_forbidden', `You may not use the agent ${bot.slug}.`);
    }
  } else if (!body.thread_root_id) {
    // A new thread that addresses no agent: the channel's lead agent picks it up.
    agent = await leadAgentOf(project, actor, members);
  }
  const { agent_name: _agentName, ...message } = body;
  return postChannelPersonMessage(project, channel.chatId, actor.userId, agent, message);
}

/** The channel's workers: every running one, then the newest finished (`GET …/board/channels/:channelId/workers`). */
export async function listBoardChannelWorkers(project: ProjectRow, actor: BotActor, channelId: string): Promise<BoardChannelWorker[]> {
  personOnly(actor);
  const channel = await channelOf(project, channelId);
  const rows = await db
    .select({
      runId: agentChatRuns.runId,
      sessionId: agentChatRuns.sessionId,
      threadRootId: agentChatRuns.threadRootId,
      status: agentChatRuns.status,
      agentName: agentChatRuns.agentName,
      createdAt: agentChatRuns.createdAt,
    })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, channel.chatId), eq(agentChatRuns.trigger, 'thread')))
    .orderBy(sql`(${agentChatRuns.status} = 'running') desc`, desc(agentChatRuns.createdAt))
    .limit(WORKERS_LISTED);
  return rows
    .filter((row): row is typeof row & { threadRootId: string } => row.threadRootId !== null)
    .map((row) => ({
      run_id: row.runId,
      session_id: row.sessionId,
      thread_root_id: row.threadRootId,
      status: row.status === 'done' || row.status === 'failed' ? row.status : 'running',
      created_at: row.createdAt.toISOString(),
      agent_name: row.agentName ?? '',
    }));
}
