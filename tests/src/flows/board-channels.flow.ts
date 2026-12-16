/**
 * Channels on the Board — topic channels of a workspace, behind `kortix_v2_ux`.
 * Spec: tests/spec/end-to-end.md § 7a4 (`BOARD-1`). Source of truth:
 * apps/api/src/projects/routes/board.ts + projects/lib/agent-bots/board-channels.ts;
 * wire contract @kortix/api-contract board.ts.
 *
 * The local profile has no sandbox and no model, so a message that wakes an
 * agent cannot start its worker here: this flow posts only as a member who may
 * use no agent of the channel, so the lead-agent rule (a new thread that
 * names no agent goes to the first agent of the channel the poster may use)
 * picks none: stored, no job. A worker per thread, the lead agent, the reply routing,
 * the channel note and `kortix board post` are proven against real Postgres in
 * `apps/api/src/__tests__/integration-board-channels.test.ts`.
 */
import {
  BoardChannelListResponseSchema,
  BoardChannelResponseSchema,
  BoardChannelWorkersResponseSchema,
  BotMessagesResponseSchema,
  PostChannelMessageResponseSchema,
  type BoardChannelListResponse,
  type BoardChannelResponse,
  type BotMessagesResponse,
  type PostChannelMessageResponse,
} from '@kortix/api-contract';
import { flow, flowMeta } from '../core/flow';
import { waitFor } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';

const ROUTES = [
  'GET /v1/workspaces/:workspaceId/board/channels',
  'POST /v1/workspaces/:workspaceId/board/channels',
  'GET /v1/workspaces/:workspaceId/board/channels/:channelId',
  'PATCH /v1/workspaces/:workspaceId/board/channels/:channelId',
  'GET /v1/workspaces/:workspaceId/board/channels/:channelId/messages',
  'POST /v1/workspaces/:workspaceId/board/channels/:channelId/messages',
  'GET /v1/workspaces/:workspaceId/board/channels/:channelId/workers',
  'PATCH /v1/projects/:projectId/features',
];
const CHANNELS = '/v1/workspaces/:projectId/board/channels';
const CHANNEL = `${CHANNELS}/:channelId`;
const MESSAGES = `${CHANNEL}/messages`;
const WORKERS = `${CHANNEL}/workers`;

const MANIFEST = [
  'project:',
  '  name: ke2e-board-channels',
  'default_agent: helper',
  'agents:',
  '  ledger:',
  '    title: Ledger',
  '    description: Keeps the books.',
  '    primary: true',
  '    prompt: You keep the books.',
  '    kortix_permissions: all',
  '  helper:',
  '    prompt: You help.',
  '    kortix_permissions: all',
  '',
].join('\n');

flow('BOARD-1', flowMeta('spaces', ROUTES, { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  await world.writeManifest(MANIFEST, 'ke2e: board channels agents');
  const params = { projectId: project.id };
  try {
    await ctx.step('with kortix_v2_ux off (the default), GET and POST /board/channels → 403 feature_disabled; ANON → 401', async () => {
      (await world.owner.get(CHANNELS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_v2_ux');
      (await world.owner.post(CHANNELS, { name: 'off' }, { params })).status(403).body().has('$.code', 'feature_disabled');
      (await ctx.client.as(ctx.P.ANON).get(CHANNELS, { params })).status(401);
    });

    await world.setFeature('kortix_v2_ux', true);
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);

    let channelId = '';
    await ctx.step('the owner creates #ops with ledger → 201; the same name → 409; a bad name or an unknown agent → 400 board_invalid', async () => {
      const res = await waitFor(() => world.owner.post(CHANNELS, { name: 'ops', topic: 'Month-end close', agents: ['ledger'] }, { params }), {
        until: (r) => r.statusCode === 201,
        timeoutMs: 30_000,
        intervalMs: 1_000,
        description: 'the roster lists ledger',
      });
      res.status(201).body().schema(BoardChannelResponseSchema)
        .has('$.channel.name', 'ops').has('$.channel.topic', 'Month-end close').has('$.channel.agents', ['ledger']).has('$.channel.last_message', null);
      channelId = res.json<BoardChannelResponse>().channel.channel_id;
      (await world.owner.post(CHANNELS, { name: 'OPS' }, { params })).status(409).body().has('$.code', 'board_channel_name_taken');
      (await world.owner.post(CHANNELS, { name: 'Bad name!' }, { params })).status(400).body().has('$.code', 'board_invalid');
      (await world.owner.post(CHANNELS, { name: 'ghosts', agents: ['ghost'] }, { params })).status(400).body().has('$.code', 'board_invalid');
    });

    await ctx.step('a member with no grant on ledger: listing it on a channel → 400 board_invalid, the answer for an unknown agent', async () => {
      (await asMember.post(CHANNELS, { name: 'books', agents: ['ledger'] }, { params })).status(400).body().has('$.code', 'board_invalid');
      const mine = (await asMember.post(CHANNELS, { name: 'books' }, { params })).status(201);
      const books = { ...params, channelId: mine.json<BoardChannelResponse>().channel.channel_id };
      (await asMember.patch(CHANNEL, { agents: ['ledger'] }, { params: books })).status(400).body().has('$.code', 'board_invalid');
    });

    const ops = { ...params, channelId };
    await ctx.step('GET a channel → 200; PATCH the topic → 200; an unknown channel → 404 board_channel_not_found', async () => {
      (await asMember.get(CHANNEL, { params: ops })).status(200).body().schema(BoardChannelResponseSchema).has('$.channel.channel_id', channelId);
      (await world.owner.patch(CHANNEL, { topic: 'April close' }, { params: ops })).status(200).body().has('$.channel.topic', 'April close');
      (await world.owner.get(CHANNEL, { params: { ...params, channelId: crypto.randomUUID() } })).status(404).body().has('$.code', 'board_channel_not_found');
    });

    let messageId = '';
    await ctx.step('a message that names no agent, from a member who may use no agent of the channel → 201 stored, no agent; a retry with its message_id → 200; an agent not in the channel → 400', async () => {
      messageId = crypto.randomUUID();
      const res = (await asMember.post(MESSAGES, { message_id: messageId, text: 'Morning all. Close starts today.' }, { params: ops })).status(201);
      res.body().schema(PostChannelMessageResponseSchema)
        .has('$.message.chat_id', channelId).has('$.message.author', 'person').has('$.message.agent_name', null).has('$.message.seq', 1);
      if (res.json<PostChannelMessageResponse>().message.user_id !== member.userId) throw new Error('the message is not the member\'s');
      (await asMember.post(MESSAGES, { message_id: messageId, text: 'Morning all. Close starts today.' }, { params: ops })).status(200);
      (await asMember.post(MESSAGES, { message_id: crypto.randomUUID(), text: 'x', agent_name: 'helper' }, { params: ops }))
        .status(400).body().has('$.code', 'board_invalid');
    });

    await ctx.step('reads: the list shows the newest message; messages oldest first; no workers', async () => {
      const list = (await asMember.get(CHANNELS, { params })).status(200);
      list.body().schema(BoardChannelListResponseSchema);
      const listed = list.json<BoardChannelListResponse>().channels.find((c) => c.channel_id === channelId);
      if (listed?.last_message?.text !== 'Morning all. Close starts today.') throw new Error(`last_message ${JSON.stringify(listed?.last_message)}`);
      const page = (await world.owner.get(MESSAGES, { params: ops })).status(200);
      page.body().schema(BotMessagesResponseSchema).has('$.has_more', false);
      if (page.json<BotMessagesResponse>().messages.map((m) => m.message_id).join() !== messageId) throw new Error('the channel reads another page');
      (await world.owner.get(`${MESSAGES}?limit=0`, { params: ops })).status(400).body().has('$.code', 'board_invalid');
      (await world.owner.get(WORKERS, { params: ops })).status(200).body().schema(BoardChannelWorkersResponseSchema).has('$.workers', []);
    });

    await ctx.step('an agent session credential never reads or posts a channel → 403', async () => {
      const session = await world.mintAgentSession({ agent: 'ledger', launcher: ctx.P.OWNER });
      for (const res of [
        await session.client.get(CHANNELS, { params }),
        await session.client.post(MESSAGES, { message_id: crypto.randomUUID(), text: 'x' }, { params: ops }),
      ]) {
        res.status(403);
        const code = res.json<{ code?: string }>().code;
        if (code !== 'operation_not_for_agents' && code !== 'board_forbidden') throw new Error(`a session credential got 403 ${code}`);
      }
    });
  } finally {
    await world.close();
  }
});
