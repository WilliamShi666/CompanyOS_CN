/**
 * Channels on the Board (project flag `kortix_v2_ux`). A channel is a topic
 * chat of the workspace on the same store as a person's 1:1 chat with an
 * agent: its id is the chat id (`BotMessage.chat_id`), and its messages are
 * `BotMessage`s.
 *
 * - Every message is stored first. A top-level message is a thread root; a
 *   reply carries its root's id (`thread_root_id`).
 * - A message that names an agent of the channel (`agent_name`, or the first
 *   `@name` in its text) wakes that agent: the thread gets one worker session
 *   (`BoardChannelWorker`), run as the person who asked. A new thread that
 *   names no agent goes to the channel's lead agent: the first of `agents`
 *   the poster may use. A reply in a thread with a worker reaches it. A reply
 *   that names no agent in a thread without one, and any message in a
 *   channel with no agents, wake nothing.
 * - One agent per thread. The worker answers in its thread.
 *
 * A channel is public to the workspace: every member reads and posts. Waking
 * an agent needs the right to use it. The API owns every rule
 * (`/v1/workspaces/:projectId/board/channels/*`). A refusal rejects with an
 * `ApiError`: 403 `feature_disabled` (flag off), 403 `operation_not_for_agents`
 * (an agent credential; the agent gate answers first), 403 `board_forbidden`
 * (any other session token), 403 `board_agent_forbidden` (a post to an agent
 * of the channel the caller may not use), 404 `board_channel_not_found`,
 * 400 `board_invalid`, 409 `board_channel_name_taken`, 409
 * `board_thread_agent`, 409 `message_id_conflict`, 429 `bot_thread_limit`.
 * No call toasts: the caller shows the refusal.
 *
 * The wire types mirror `@kortix/api-contract` board.ts; this package does
 * not import it (`src/contract-drift.test.ts` holds the two equal).
 */

import { backendApi } from '../../http/api-client';
import type { BotChatWorker, BotMessage, BotMessageAuthor, BotMessageListOptions, BotMessagesResponse } from './bots';
import { unwrap } from './shared';

/** A topic channel of the workspace. */
export interface BoardChannel {
  /** The channel's id: the `chat_id` of its messages. */
  channel_id: string;
  project_id: string;
  /** Unique in the workspace, without the `#`: lower case letters, digits, `-` and `_`. */
  name: string;
  topic: string;
  /** The agents the channel can wake (agent names from kortix.yaml). */
  agents: string[];
  created_by_user_id: string | null;
  /** The newest message, for a list row; null before the first one. */
  last_message: {
    text: string;
    /** ISO 8601. */
    at: string;
    author: BotMessageAuthor;
    /** The agent that wrote it, or the agent a person addressed; null when none. */
    agent_name: string | null;
  } | null;
  /** ISO 8601. */
  created_at: string;
  /** ISO 8601. */
  updated_at: string;
}

/** A new channel (`createBoardChannel`). */
export interface BoardChannelCreateInput {
  /** Lower case letters, digits, `-` and `_`, starting with a letter or digit; at most 80 characters. */
  name: string;
  /** At most 250 characters. */
  topic?: string;
  /** Agent names, at most 20. Each must be an agent the caller may use. */
  agents?: string[];
}

/** A change to a channel (`updateBoardChannel`). */
export interface BoardChannelUpdateInput {
  /** At most 250 characters. */
  topic?: string;
  /** Replaces the list. Each added agent must be one the caller may use. */
  agents?: string[];
}

/** A person's message to a channel (`postBoardChannelMessage`). */
export interface BoardChannelMessageInput {
  /** A v4 UUID the client makes: a retry with the same id returns the same message and starts nothing new. */
  message_id: string;
  /** Markdown, at most 32,000 characters. */
  text: string;
  /** Files already uploaded to the workspace, by path; at most 10. */
  files?: { path: string }[];
  /** Reply in this thread: the `message_id` of a top-level message of the same channel. Absent: a new thread. */
  thread_root_id?: string;
  /**
   * The agent to wake. Absent: the first `@name` in `text` that names an agent
   * of the channel; none: a new thread goes to the channel's lead agent (the
   * first of `agents` the poster may use), and a reply reaches its thread's
   * worker or wakes nothing.
   */
  agent_name?: string;
}

/** A session working on one thread of a channel, and the agent it runs. */
export interface BoardChannelWorker extends BotChatWorker {
  agent_name: string;
}

function segment(value: string, what: string): string {
  if (value === '.' || value === '..' || !value) {
    throw new Error(`Refused the ${what} "${value}": a "." or ".." segment would send the request to another endpoint. Pass ids exactly as Kortix prints them.`);
  }
  return encodeURIComponent(value);
}

const channelsPath = (projectId: string) => `/workspaces/${segment(projectId, 'workspace id')}/board/channels`;
const channelPath = (projectId: string, channelId: string) => `${channelsPath(projectId)}/${segment(channelId, 'channel id')}`;

/**
 * The workspace's channels, newest activity first.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function listBoardChannels(projectId: string): Promise<BoardChannel[]> {
  return unwrap(
    await backendApi.get<{ channels: BoardChannel[] }>(channelsPath(projectId), { showErrors: false }),
    'Channels request failed',
  ).channels;
}

/**
 * Create a channel. Rejects with 409 `board_channel_name_taken`, 400 `board_invalid` (a bad name, an unknown agent, or one the caller may not use).
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function createBoardChannel(projectId: string, input: BoardChannelCreateInput): Promise<BoardChannel> {
  return unwrap(
    await backendApi.post<{ channel: BoardChannel }>(channelsPath(projectId), input, { showErrors: false }),
    'Channel create failed',
  ).channel;
}

/**
 * One channel. Rejects with 404 `board_channel_not_found`.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function getBoardChannel(projectId: string, channelId: string): Promise<BoardChannel> {
  return unwrap(
    await backendApi.get<{ channel: BoardChannel }>(channelPath(projectId, channelId), { showErrors: false }),
    'Channel request failed',
  ).channel;
}

/**
 * Change a channel's topic or its agents.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function updateBoardChannel(projectId: string, channelId: string, input: BoardChannelUpdateInput): Promise<BoardChannel> {
  return unwrap(
    await backendApi.patch<{ channel: BoardChannel }>(channelPath(projectId, channelId), input, { showErrors: false }),
    'Channel update failed',
  ).channel;
}

/**
 * One page of a channel's messages: the newest ones, or the ones before
 * `options.before`, oldest first. `thread_root_id`: one thread, its root and
 * every reply.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function listBoardChannelMessages(projectId: string, channelId: string, options?: BotMessageListOptions): Promise<BotMessagesResponse> {
  const params = new URLSearchParams();
  if (options?.before !== undefined) params.set('before', String(options.before));
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  if (options?.q) params.set('q', options.q);
  if (options?.thread_root_id) params.set('thread_root_id', options.thread_root_id);
  const query = params.toString();
  return unwrap(
    await backendApi.get<BotMessagesResponse>(`${channelPath(projectId, channelId)}/messages${query ? `?${query}` : ''}`, { showErrors: false }),
    'Channel messages request failed',
  );
}

/**
 * Post a person's message to a channel. The message is stored first and comes
 * back at once; an agent it names starts after, in the message's thread. A
 * retry with the same `message_id` resolves the same message.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function postBoardChannelMessage(projectId: string, channelId: string, body: BoardChannelMessageInput): Promise<BotMessage> {
  return unwrap(
    await backendApi.post<{ message: BotMessage }>(`${channelPath(projectId, channelId)}/messages`, body, { showErrors: false }),
    'Channel message send failed',
  ).message;
}

/**
 * The sessions working on a channel's threads: every running one, then the newest finished ones.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export async function listBoardChannelWorkers(projectId: string, channelId: string): Promise<BoardChannelWorker[]> {
  return unwrap(
    await backendApi.get<{ workers: BoardChannelWorker[] }>(`${channelPath(projectId, channelId)}/workers`, { showErrors: false }),
    'Channel workers request failed',
  ).workers;
}
