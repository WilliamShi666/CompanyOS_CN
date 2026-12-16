/**
 * Channels on the Board: `/v1/workspaces/:workspaceId/board/channels/*`
 * (`BOARD_ROUTES`, contract `@kortix/api-contract` board.ts), legacy
 * `/v1/projects/...`. Flag `kortix_v2_ux`; off: `403 feature_disabled`.
 *
 * The routes build a `BotActor` from the credential and hand plain values to
 * `projects/lib/agent-bots/board-channels.ts`, which owns every rule. Every
 * route is a person's (`x-kortix-exposure: human`): an agent credential gets
 * `403 operation_not_for_agents` from the agent gate, and any other
 * session-bound credential `403 board_forbidden` here. The caller must be a
 * workspace member who may read session content (`project.session.read`, the
 * leaf of the Agent 1:1 messages). Errors: body `{ error, code }`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  BOARD_LIMITS,
  BOT_LIMITS,
  BoardChannelCreateInputSchema,
  BoardChannelListResponseSchema,
  BoardChannelResponseSchema,
  BoardChannelUpdateInputSchema,
  BoardChannelWorkersResponseSchema,
  BotMessagesQuerySchema,
  BotMessagesResponseSchema,
  PostChannelMessageBodySchema,
  PostChannelMessageResponseSchema,
} from '@kortix/api-contract';
import type { Context } from 'hono';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody, queryText } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import type { ProjectRow } from '../lib/serializers';
import * as board from '../lib/agent-bots/board-channels';
import { AgentBotError, type BotActor } from '../lib/agent-bots/types';

type BoardContext = Context<AppEnv>;

const projectParams = z.object({ workspaceId: z.string() });
const channelParams = projectParams.extend({ channelId: z.string() });
const BOARD_ERRORS = errors(400, 403, 404);
const ACCESS =
  'A person who may read the workspace\'s session content. An agent credential: `403 operation_not_for_agents` (the agent gate answers ' +
  'first); any other session credential: `403 board_forbidden`. Flag `kortix_v2_ux`; off: `403 feature_disabled`.';

interface Scope {
  project: ProjectRow;
  actor: BotActor;
}

/** The workspace, the flag, and who calls. A Response when the request ends here. */
async function scopeOf(c: BoardContext): Promise<Scope | Response> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'session');
  if (!loaded) return c.json({ error: 'Not found', code: 'board_channel_not_found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'kortix_v2_ux');
  if (gate) return gate;
  if (callerKortixSessionId(c) !== null || isProjectSessionPrincipal(c)) {
    return c.json({ error: 'A session credential cannot read or post a channel.', code: 'board_forbidden' }, 403);
  }
  // A channel's messages are session content: the leaf of the Agent 1:1 messages.
  if (!(await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, 'project.session.read'))) {
    return c.json({ error: 'This credential may not read session content.', code: 'board_forbidden' }, 403);
  }
  return {
    project: loaded.row,
    // `use` of an agent is decided by the agent gate on this actor; a channel configures no agent.
    actor: { userId: loaded.userId, iam: loaded.actor, mayWriteAgents: false, sessionId: null, sessionBound: false },
  };
}

async function parseBody<T>(c: BoardContext, schema: z.ZodType<T>): Promise<T | Response> {
  const raw = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`);
  return c.json({ error: `The request body is invalid. ${issues.join('; ')}`, code: 'board_invalid' }, 400);
}

/** The shared store's refusals, in the board's codes where one exists. */
const STORE_CODES: Readonly<Record<string, string>> = { bot_invalid: 'board_invalid', bot_forbidden: 'board_forbidden', bot_not_found: 'board_channel_not_found' };

function failure(c: BoardContext, error: unknown): Response {
  if (error instanceof board.BoardError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof AgentBotError) return c.json({ error: error.message, code: STORE_CODES[error.code] ?? error.code }, error.status);
  throw error;
}

/** Mount a handler: scope, then `fn`, with a refusal answered as its body. */
function handler(fn: (c: BoardContext, scope: Scope) => Promise<Response>): never {
  return (async (c: BoardContext) => {
    const scope = await scopeOf(c);
    if (scope instanceof Response) return scope;
    try {
      return await fn(c, scope);
    } catch (error) {
      return failure(c, error);
    }
  }) as never;
}

const channelId = (c: BoardContext) => c.req.param('channelId') ?? '';

const MESSAGES_QUERY_DOCS = z.object({
  before: queryText('Only messages with a lower `seq` (exclusive): the page before the one you hold.'),
  limit: queryText(`At most this many messages, 1-${BOT_LIMITS.messages_page_max}. Default 50.`),
  q: queryText('Only messages whose text contains this, case-insensitive. At most 200 characters.'),
  thread_root_id: queryText('Only one thread: its root message and every reply in it.'),
});

const common = { 'x-kortix-action': 'project.read' as const, 'x-kortix-exposure': 'human' as const, tags: ['board'], ...auth };

function registerBoardChannelRoutes(): void {
  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'get',
      path: '/{workspaceId}/board/channels',
      operationId: 'board.channels.list',
      summary: 'List the channels of a workspace',
      description: `The workspace's channels, newest activity first, at most ${BOARD_LIMITS.list_max}, each with its agents and newest message. ${ACCESS}`,
      request: { params: projectParams },
      responses: { 200: json(BoardChannelListResponseSchema, 'The channels'), ...BOARD_ERRORS },
    }),
    handler(async (c, scope) => c.json({ channels: await board.listBoardChannels(scope.project, scope.actor) }, 200)),
  );

  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'post',
      path: '/{workspaceId}/board/channels',
      operationId: 'board.channels.create',
      summary: 'Create a channel',
      description:
        'A topic channel of the workspace, with the agents it can wake. `409 board_channel_name_taken` when the name is taken; `400 board_invalid` ' +
        `for a bad name, an unknown agent or an agent the caller may not use (one answer: a hidden agent never shows). ${ACCESS}`,
      request: {
        params: projectParams,
        body: { content: { 'application/json': { schema: lenientBody(BoardChannelCreateInputSchema.shape) } }, required: true },
      },
      responses: { 201: json(BoardChannelResponseSchema, 'The new channel'), ...BOARD_ERRORS, ...errors(409) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BoardChannelCreateInputSchema);
      if (body instanceof Response) return body;
      return c.json({ channel: await board.createBoardChannel(scope.project, scope.actor, body) }, 201);
    }),
  );

  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'get',
      path: '/{workspaceId}/board/channels/{channelId}',
      operationId: 'board.channels.get',
      summary: 'Read a channel',
      description: `One channel with its agents and newest message. \`404 board_channel_not_found\`. ${ACCESS}`,
      request: { params: channelParams },
      responses: { 200: json(BoardChannelResponseSchema, 'The channel'), ...BOARD_ERRORS },
    }),
    handler(async (c, scope) => c.json({ channel: await board.getBoardChannel(scope.project, scope.actor, channelId(c)) }, 200)),
  );

  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'patch',
      path: '/{workspaceId}/board/channels/{channelId}',
      operationId: 'board.channels.update',
      summary: 'Change a channel',
      description:
        'Change the topic, or replace the agents. Each added agent must exist and be one the caller may use, else `400 board_invalid` ' +
        `(one answer for both). ${ACCESS}`,
      request: {
        params: channelParams,
        body: { content: { 'application/json': { schema: lenientBody(BoardChannelUpdateInputSchema.shape) } }, required: true },
      },
      responses: { 200: json(BoardChannelResponseSchema, 'The channel'), ...BOARD_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BoardChannelUpdateInputSchema);
      if (body instanceof Response) return body;
      return c.json({ channel: await board.updateBoardChannel(scope.project, scope.actor, channelId(c), body) }, 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'get',
      path: '/{workspaceId}/board/channels/{channelId}/messages',
      operationId: 'board.channels.messages.list',
      summary: "Read a channel's messages",
      description: `One page of the channel, oldest first. \`before\` pages back by \`seq\`; \`thread_root_id\` reads one thread. ${ACCESS}`,
      request: { params: channelParams, query: MESSAGES_QUERY_DOCS },
      responses: { 200: json(BotMessagesResponseSchema, 'One page of the channel'), ...BOARD_ERRORS },
    }),
    handler(async (c, scope) => {
      const parsed = BotMessagesQuerySchema.safeParse(c.req.query());
      if (!parsed.success) return c.json({ error: 'The query is invalid.', code: 'board_invalid' }, 400);
      return c.json(await board.listBoardChannelMessages(scope.project, scope.actor, channelId(c), parsed.data), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'post',
      path: '/{workspaceId}/board/channels/{channelId}/messages',
      operationId: 'board.channels.messages.create',
      summary: 'Post to a channel',
      description:
        'A person\'s message, stored first. It wakes the agent it names (`agent_name`, else the first `@name` of an agent of the channel): the ' +
        'thread gets a session of that agent, run as the poster. A new thread that names no agent goes to the channel\'s lead agent: the first ' +
        'agent of its list the poster may use. A reply reaches its thread\'s agent; a reply that names no agent in a thread without one, and any ' +
        'message in a channel with no agents, wake nothing. ' +
        '`201`; a retry with the same `message_id` is `200`; the same id with other content `409 message_id_conflict`. `400 board_invalid` for a ' +
        'reply to no thread of this channel or an agent not in it; `403 board_agent_forbidden` for an agent of the channel the caller may not use; ' +
        '`409 board_thread_agent` when another agent works ' +
        `on the thread; \`429 bot_thread_limit\`. ${ACCESS}`,
      request: {
        params: channelParams,
        body: { content: { 'application/json': { schema: lenientBody(PostChannelMessageBodySchema.shape) } }, required: true },
      },
      responses: {
        201: json(PostChannelMessageResponseSchema, 'The message, stored'),
        200: json(PostChannelMessageResponseSchema, 'The message of an earlier try with the same id'),
        ...BOARD_ERRORS,
        ...errors(409, 429, 503),
      },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, PostChannelMessageBodySchema);
      if (body instanceof Response) return body;
      const posted = await board.postBoardChannelMessage(scope.project, scope.actor, channelId(c), body);
      return c.json({ message: posted.message }, posted.created ? 201 : 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      ...common,
      method: 'get',
      path: '/{workspaceId}/board/channels/{channelId}/workers',
      operationId: 'board.channels.workers.list',
      summary: "List a channel's agent sessions",
      description: `The sessions working on the channel's threads: every running one, then the newest finished. ${ACCESS}`,
      request: { params: channelParams },
      responses: { 200: json(BoardChannelWorkersResponseSchema, 'The workers'), ...BOARD_ERRORS },
    }),
    handler(async (c, scope) => c.json({ workers: await board.listBoardChannelWorkers(scope.project, scope.actor, channelId(c)) }, 200)),
  );
}

export function registerBoardRoutes(): void {
  registerBoardChannelRoutes();
}
