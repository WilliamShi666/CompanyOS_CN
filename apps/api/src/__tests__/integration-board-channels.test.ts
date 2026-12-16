/**
 * Integration test (real local DB, real routes, real git): Channels on the
 * Board (flag `kortix_v2_ux`, projects/lib/agent-bots/board-channels.ts,
 * contract `@kortix/api-contract` board.ts). A channel is an `agent_chats` row
 * with `kind = 'channel'` on the decoupled store of the Agent 1:1 (threads.ts).
 *
 * People: OWNER (manager; may use ledger and scout), A and B (members; may use
 * ledger only).
 *
 * - Create: `201` with the agents; the same name is `409
 *   board_channel_name_taken`; an unknown agent and an agent the caller may
 *   not use both `400 board_invalid`, with one message (a hidden agent never shows).
 * - A new thread that addresses no agent goes to the channel's lead agent:
 *   the first agent of its list the poster may use. A channel with no agents
 *   (people only), or none the poster may use, queues no job.
 * - `@ledger` in the text starts one worker of ledger for the thread, run as
 *   the poster, with the channel note; the run records `agent_name`.
 * - A reply by another person reaches the same worker, as that person.
 * - An explicit other agent in that thread is `409 board_thread_agent`.
 * - The worker posts back with `kortix board post` (`agent_name` = ledger)
 *   and reads the channel with `kortix board history`.
 * - The list is newest activity first; the workers list names the agent.
 * - Flag off: `403 feature_disabled`. A session token: `403`.
 *
 * Stubbed as in integration-agent-chat-threads.test.ts: the session create
 * (the fake builds the real chat context and records the run the way session
 * create does), the drain kick, and the immediate queue run.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as realLifecycle from '../projects/session-lifecycle';
import * as realDrain from '../projects/session-lifecycle/drain';
import * as realJobQueue from '../shared/job-queue';
import type { CreateSessionCommand, SessionLifecycleResult } from '../projects/session-lifecycle';

const createCalls: CreateSessionCommand[] = [];
const notes = new Map<string, string>();
const sessionByCreateKey = new Map<string, string>();

/** The worker create, faked: one session per key; the chat context and the run as session create builds them. */
async function fakeCreateSession(command: CreateSessionCommand): Promise<SessionLifecycleResult> {
  createCalls.push(command);
  const key = command.idempotencyKey!;
  let sessionId = sessionByCreateKey.get(key);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    sessionByCreateKey.set(key, sessionId);
    const agentName = String((command.body as { agent_name?: string }).agent_name ?? '');
    await insertSession(sessionId, command.userId, agentName, command.metadata ?? {});
    const context = await agentChatSessionContext(command.project, command.botChatId!, command.agentChatThreadRootId ?? null, { agentName, userId: command.userId });
    if (!context) throw new Error('no chat context for the worker');
    notes.set(sessionId, String(context.context[AGENT_CHAT_NOTE_CONTEXT_KEY] ?? ''));
    await recordAgentChatSessionRun({
      chatId: context.chatId,
      sessionId,
      userId: context.userId,
      title: String((command.body as { title_source?: string }).title_source ?? ''),
      threadRootId: command.agentChatThreadRootId ?? null,
      agentName: context.kind === 'channel' ? context.agentName : null,
    });
  }
  return { status: 'created', sessionId, row: { sessionId } as never };
}

mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));
mock.module('../projects/session-lifecycle', () => ({
  ...realLifecycle,
  createSession: fakeCreateSession,
  drainSessionLifecycleQueue: async () => undefined,
}));
mock.module('../shared/job-queue', () => ({ ...realJobQueue, runQueueNow: async () => 0 }));

const { AGENT_CHAT_NOTE_CONTEXT_KEY } = await import('@kortix/api-contract');
const { accountMembers, accounts, jobQueue, projectMembers, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } = await import('@kortix/db');
const { agentChatRuns, agentChats } = await import('@kortix/db/schema');
const { and, asc, eq, inArray, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { grantBotToPerson } = await import('../projects/lib/agent-bots/grants');
const { recordAgentChatSessionRun } = await import('../projects/lib/agent-bots/runs');
const { agentChatSessionContext } = await import('../projects/lib/agent-bots/session-hooks');
const { AGENT_CHAT_CHANNEL_QUEUE, AGENT_CHAT_RUNNING_THREADS_MAX, routeAgentChatMessage } = await import('../projects/lib/agent-bots/threads');
const { isEarlierChatGeneration } = await import('../projects/lib/session-visibility');
const { createAccountToken } = await import('../repositories/account-tokens');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
import type { LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: ledger
project:
  name: board-channels
agents:
  ledger:
    title: Ledger
    description: Keeps the books.
    primary: true
    prompt: You keep the books.
    tools: "*"
  scout:
    title: Scout
    description: Finds things.
    primary: true
    prompt: You find things.
    tools: "*"
`;

const FLAGS = { experimental: { kortix_v2_ux: true } };
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const USERS = [OWNER, A, B];
const keys: Record<string, string> = {};
let upstream: LocalGitUpstream;

async function req(method: string, path: string, key: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/projects/${project}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

async function insertSession(sessionId: string, userId: string, agentName: string, metadata: Record<string, unknown> = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: agentName || 'ledger',
    status: 'running',
    createdBy: userId,
    visibility: 'private',
    spaceId: null,
    metadata,
  });
}

/** A session's own token, as its box holds it. */
async function sessionKey(sessionId: string, userId: string) {
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active', config: {}, metadata: {} });
  return (await createAccountToken({ accountId: ACCOUNT, userId, projectId: PROJECT, sessionId, name: 'board-channels-session' })).secretKey;
}

const jobOf = async (messageId: string) =>
  (await db.select().from(jobQueue).where(and(eq(jobQueue.queue, AGENT_CHAT_CHANNEL_QUEUE), eq(jobQueue.jobKey, `agent-chat-msg:${messageId}`))))[0];

/** Run a message's routing job once, as the queue would. */
async function route(messageId: string) {
  const job = await jobOf(messageId);
  expect(job).toBeDefined();
  await routeAgentChatMessage({ payload: job!.payload, attempts: 1, maxAttempts: job!.maxAttempts });
  await db.update(jobQueue).set({ status: 'done' }).where(eq(jobQueue.jobId, job!.jobId));
}

/** A worker's first prompt as the model reads it. */
function promptText(command: { postCreate?: unknown[] }): string {
  const prompt = command.postCreate?.[0] as { text: string; parts?: Array<{ text?: string }> };
  return prompt.parts ? prompt.parts.map((part) => part.text ?? '').join('\n') : prompt.text;
}

let channelId = '';
const runsOf = async () =>
  db.select().from(agentChatRuns).where(and(eq(agentChatRuns.chatId, channelId), eq(agentChatRuns.trigger, 'thread'))).orderBy(asc(agentChatRuns.createdAt));
const post = (body: Record<string, unknown>, key = keys[A]!) =>
  req('POST', `/board/channels/${channelId}/messages`, key, { message_id: crypto.randomUUID(), ...body });

beforeAll(async () => {
  upstream = createLocalGitUpstream('board-channels', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'board-channels-test' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'board-channels', repoUrl: upstream.repoUrl, metadata: FLAGS },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'board-channels-off', repoUrl: upstream.repoUrl, metadata: {} },
  ]);
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    { userId: A, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: B, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const },
    { accountId: ACCOUNT, projectId: PROJECT, userId: A, projectRole: 'member' as const },
    { accountId: ACCOUNT, projectId: PROJECT, userId: B, projectRole: 'member' as const },
    { accountId: ACCOUNT, projectId: FLAG_OFF_PROJECT, userId: A, projectRole: 'member' as const },
  ]);
  for (const userId of [OWNER, A, B]) await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId, grantedBy: OWNER });
  await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'scout', userId: OWNER, grantedBy: OWNER });
  for (const id of USERS) {
    keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'board-channels-test', agentGrant: null as any })).secretKey;
  }
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.session_lifecycle_commands where account_id = ${ACCOUNT}::uuid`);
  await db.delete(jobQueue).where(eq(jobQueue.queue, AGENT_CHAT_CHANNEL_QUEUE));
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

let rootLedger = '';
let workerLedger = '';

describe('channels', () => {
  test('create: 201 with its agents; a taken name 409; an unknown agent and an agent the caller may not use both 400', async () => {
    const created = await req('POST', '/board/channels', keys[OWNER]!, { name: 'ops', topic: 'Month-end close', agents: ['ledger', 'scout'] });
    expect(created.status).toBe(201);
    expect(created.body.channel).toMatchObject({ project_id: PROJECT, name: 'ops', topic: 'Month-end close', agents: ['ledger', 'scout'], created_by_user_id: OWNER, last_message: null });
    channelId = created.body.channel.channel_id;
    const [chat] = await db.select().from(agentChats).where(eq(agentChats.chatId, channelId));
    expect(chat).toMatchObject({ kind: 'channel', agentName: null, userId: null, projectId: PROJECT });

    const taken = await req('POST', '/board/channels', keys[A]!, { name: 'OPS', agents: [] });
    expect([taken.status, taken.body.code]).toEqual([409, 'board_channel_name_taken']);
    const unknown = await req('POST', '/board/channels', keys[OWNER]!, { name: 'nobody', agents: ['ghost'] });
    expect([unknown.status, unknown.body.code]).toEqual([400, 'board_invalid']);
    const badName = await req('POST', '/board/channels', keys[OWNER]!, { name: 'Bad name!' });
    expect([badName.status, badName.body.code]).toEqual([400, 'board_invalid']);
    const forbidden = await req('POST', '/board/channels', keys[A]!, { name: 'scouting', agents: ['scout'] });
    expect([forbidden.status, forbidden.body.code]).toEqual([400, 'board_invalid']);
    // The same answer as for an agent that does not exist: the caller cannot tell a hidden agent from a missing one.
    const missing = await req('POST', '/board/channels', keys[A]!, { name: 'scouting', agents: ['ghost'] });
    expect(forbidden.body.error.replace('scout', 'ghost')).toBe(missing.body.error);
    // A member creates a channel with the agents they may use.
    const mine = await req('POST', '/board/channels', keys[A]!, { name: 'books', agents: ['ledger'] });
    expect(mine.status).toBe(201);
    // A 1:1 chat is untouched by a channel: the person's chats list no channel.
    expect((await db.select().from(agentChats).where(eq(agentChats.projectId, PROJECT))).every((row) => row.kind === 'channel')).toBe(true);
  });

  test("a new thread that addresses no agent goes to the channel's lead agent", async () => {
    const res = await post({ text: 'Morning all. Close starts today.' });
    expect(res.status).toBe(201);
    // ops lists ledger, then scout: ledger is the first one A may use.
    expect(res.body.message).toMatchObject({ chat_id: channelId, author: 'person', user_id: A, agent_name: 'ledger', thread_root_id: null, seq: 1 });
    const job = await jobOf(res.body.message.message_id);
    expect(job).toMatchObject({ status: 'queued', payload: { message_id: res.body.message.message_id, agent_name: 'Ledger' } });
    const retry = await req('POST', `/board/channels/${channelId}/messages`, keys[A]!, { message_id: res.body.message.message_id, text: 'Morning all. Close starts today.' });
    expect(retry.status).toBe(200);
    // Not routed here: the next test starts the first worker. Done, so it holds no thread slot.
    await db.update(jobQueue).set({ status: 'done' }).where(eq(jobQueue.jobId, job!.jobId));
  });

  test('@ledger starts one worker of ledger for the thread, run as the poster, with the channel note', async () => {
    const res = await post({ text: '@ledger total the March invoices.' });
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ agent_name: 'ledger', thread_root_id: null });
    rootLedger = res.body.message.message_id;
    const job = await jobOf(rootLedger);
    expect(job).toMatchObject({ status: 'queued', orderKey: `agent-chat:${channelId}:${rootLedger}`, payload: { message_id: rootLedger, agent_name: 'Ledger' } });
    await route(rootLedger);
    expect(createCalls).toHaveLength(1);
    const command = createCalls[0]!;
    expect(command).toMatchObject({ userId: A, botChatId: channelId, agentChatThreadRootId: rootLedger, body: { agent_name: 'ledger' } });
    // Every member who replies drives a channel worker: never one person's private session.
    expect(command.visibility).toBe('project');
    const prompt = promptText(command);
    expect(prompt.startsWith('@ledger total the March invoices.')).toBe(true);
    expect(prompt).toContain('in the channel #ops (topic: Month-end close)');
    // The channel's earlier message is quoted as context, by its author's name.
    expect(prompt).toContain('Close starts today.');
    const runs = await runsOf();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ threadRootId: rootLedger, agentName: 'ledger', requestedByUserId: A, status: 'running' });
    workerLedger = runs[0]!.sessionId;
    const note = notes.get(workerLedger) ?? '';
    expect(note).toContain('## This channel');
    expect(note).toContain('#ops');
    expect(note).toContain('kortix board post');
    expect(note).toContain(`kortix board history`);
  });

  test("a reply by another person reaches the same worker, as that person; another agent in that thread is 409", async () => {
    const reply = await post({ text: 'Use the April rate.', thread_root_id: rootLedger }, keys[B]!);
    expect(reply.status).toBe(201);
    expect(reply.body.message).toMatchObject({ thread_root_id: rootLedger, agent_name: 'ledger', user_id: B });
    await route(reply.body.message.message_id);
    expect(createCalls).toHaveLength(1);
    const [delivery] = await db
      .select()
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat:msg:${reply.body.message.message_id}`));
    expect(delivery).toMatchObject({ sessionId: workerLedger, actorUserId: B, commandType: 'continue_session' });
    expect(JSON.stringify(delivery!.payload)).toContain('Use the April rate.');

    const other = await post({ text: 'Scout, look too.', thread_root_id: rootLedger, agent_name: 'scout' }, keys[OWNER]!);
    expect([other.status, other.body.code]).toEqual([409, 'board_thread_agent']);
    const notMember = await req('POST', `/board/channels/${channelId}/messages`, keys[OWNER]!, { message_id: crypto.randomUUID(), text: 'x', agent_name: 'ghost' });
    expect([notMember.status, notMember.body.code]).toEqual([400, 'board_invalid']);
    // A named agent the caller may not use: 403, nothing stored.
    const refused = await post({ text: '@scout find the receipts.' });
    expect([refused.status, refused.body.code]).toEqual([403, 'board_agent_forbidden']);
  });

  test('a new thread to scout gets its own worker of scout, run as its poster', async () => {
    const res = await post({ text: 'Find the missing receipts.', agent_name: 'scout' }, keys[OWNER]!);
    expect(res.status).toBe(201);
    await route(res.body.message.message_id);
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1]).toMatchObject({ userId: OWNER, body: { agent_name: 'scout' } });
    const runs = await runsOf();
    expect(runs.map((run) => [run.agentName, run.requestedByUserId])).toEqual([
      ['ledger', A],
      ['scout', OWNER],
    ]);
  });

  test('the worker posts back with `kortix board post` and reads the channel with `kortix board history`', async () => {
    const token = await sessionKey(workerLedger, A);
    const posted = await req('POST', `/sessions/${workerLedger}/chat-messages`, token, { text: 'March total: 4,210 EUR.' });
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({ chat_id: channelId, author: 'agent', source: 'cli', thread_root_id: rootLedger, agent_name: 'ledger' });
    const read = await req('GET', `/sessions/${workerLedger}/chat-messages?limit=200`, token);
    expect(read.status).toBe(200);
    expect(read.body.messages.map((m: { text: string }) => m.text)).toContain('Morning all. Close starts today.');
    // A session token never reads the channel routes.
    const bySession = await req('GET', '/board/channels', token);
    expect(bySession.status).toBe(403);
  });

  test('reads: the list is newest activity first; one thread; the workers name their agent', async () => {
    const list = await req('GET', '/board/channels', keys[B]!);
    expect(list.status).toBe(200);
    expect(list.body.channels.map((c: { name: string }) => c.name)).toEqual(['ops', 'books']);
    expect(list.body.channels[0].last_message).toMatchObject({ author: 'agent', agent_name: 'ledger', text: 'March total: 4,210 EUR.' });
    const thread = await req('GET', `/board/channels/${channelId}/messages?thread_root_id=${rootLedger}`, keys[B]!);
    expect(thread.status).toBe(200);
    expect(thread.body.messages.map((m: { text: string }) => m.text)).toEqual(['@ledger total the March invoices.', 'Use the April rate.', 'March total: 4,210 EUR.']);
    const workers = await req('GET', `/board/channels/${channelId}/workers`, keys[B]!);
    expect(workers.status).toBe(200);
    expect(workers.body.workers.map((w: { agent_name: string; status: string }) => [w.agent_name, w.status]).sort()).toEqual([
      ['ledger', 'running'],
      ['scout', 'running'],
    ]);
    const patched = await req('PATCH', `/board/channels/${channelId}`, keys[A]!, { topic: 'Close for March', agents: ['ledger'] });
    expect(patched.status).toBe(200);
    expect(patched.body.channel).toMatchObject({ topic: 'Close for March', agents: ['ledger'] });
    const missing = await req('GET', `/board/channels/${crypto.randomUUID()}`, keys[A]!);
    expect([missing.status, missing.body.code]).toEqual([404, 'board_channel_not_found']);
  });

  test(`${AGENT_CHAT_RUNNING_THREADS_MAX} busy threads: a reply that wakes an agent in a thread with no worker is 429; a reply to a working thread goes through`, async () => {
    const running = (await runsOf()).filter((run) => run.status === 'running').length;
    const padding = Array.from({ length: Math.max(0, AGENT_CHAT_RUNNING_THREADS_MAX - running) }, () => crypto.randomUUID());
    // A thread with no agent: posted while the channel lists none, so no lead agent takes it.
    expect((await req('PATCH', `/board/channels/${channelId}`, keys[A]!, { agents: [] })).status).toBe(200);
    const quiet = await post({ text: 'Who has the receipts?' });
    expect(quiet.status).toBe(201);
    expect(quiet.body.message.agent_name).toBeNull();
    expect(await jobOf(quiet.body.message.message_id)).toBeUndefined();
    expect((await req('PATCH', `/board/channels/${channelId}`, keys[A]!, { agents: ['ledger'] })).status).toBe(200);
    if (padding.length > 0) {
      await db.insert(agentChatRuns).values(padding.map((sessionId) => ({ chatId: channelId, sessionId, trigger: 'thread', threadRootId: crypto.randomUUID(), status: 'running', requestedByUserId: A, title: 'busy' })));
    }
    try {
      // The quiet thread has no worker: waking ledger there starts its first one, so it counts.
      const refused = await post({ text: '@ledger find them.', thread_root_id: quiet.body.message.message_id });
      expect([refused.status, refused.body.code]).toEqual([429, 'bot_thread_limit']);
      expect(await jobOf(refused.body.message?.message_id ?? crypto.randomUUID())).toBeUndefined();
      const reply = await post({ text: 'And the May rate?', thread_root_id: rootLedger });
      expect(reply.status).toBe(201);
    } finally {
      if (padding.length > 0) await db.delete(agentChatRuns).where(inArray(agentChatRuns.sessionId, padding));
    }
    const woke = await post({ text: '@ledger find them.', thread_root_id: quiet.body.message.message_id });
    expect(woke.status).toBe(201);
    expect(await jobOf(woke.body.message.message_id)).toMatchObject({ status: 'queued', queue: AGENT_CHAT_CHANNEL_QUEUE });
  });

  test("a channel worker reads an earlier worker of its thread only when the same person started both and acts now", async () => {
    const thread = crypto.randomUUID();
    const [earlierA, laterB, laterA] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const at = (offsetMs: number) => new Date(Date.now() - 60_000 + offsetMs);
    await db.insert(agentChatRuns).values([
      { chatId: channelId, sessionId: earlierA, trigger: 'thread', threadRootId: thread, status: 'done', requestedByUserId: A, title: 'a', createdAt: at(0) },
      { chatId: channelId, sessionId: laterB, trigger: 'thread', threadRootId: thread, status: 'running', requestedByUserId: B, title: 'b', createdAt: at(1_000) },
      { chatId: channelId, sessionId: laterA, trigger: 'thread', threadRootId: thread, status: 'running', requestedByUserId: A, title: 'c', createdAt: at(2_000) },
    ]);
    try {
      expect(await isEarlierChatGeneration(PROJECT, laterB, earlierA, B)).toBe(false);
      expect(await isEarlierChatGeneration(PROJECT, laterA, earlierA, A)).toBe(true);
      // B replied in A's thread, so A's worker now acts for B: B still reads nothing of A's.
      expect(await isEarlierChatGeneration(PROJECT, laterA, earlierA, B)).toBe(false);
    } finally {
      await db.delete(agentChatRuns).where(inArray(agentChatRuns.sessionId, [earlierA, laterB, laterA]));
    }
  });

  test('the lead agent is the first one the poster may use; a channel with no agents queues no job; a reply never goes to the lead', async () => {
    const triage = await req('POST', '/board/channels', keys[OWNER]!, { name: 'triage', agents: ['scout', 'ledger'] });
    expect(triage.status).toBe(201);
    // The list keeps the order it was given: scout leads.
    expect(triage.body.channel.agents).toEqual(['scout', 'ledger']);
    const triageId = triage.body.channel.channel_id;
    const postTo = (chat: string, key: string, body: Record<string, unknown>) =>
      req('POST', `/board/channels/${chat}/messages`, key, { message_id: crypto.randomUUID(), ...body });
    // OWNER may use scout, the first listed; A may use only ledger, the second.
    const byOwner = await postTo(triageId, keys[OWNER]!, { text: 'Look at the new receipts.' });
    expect([byOwner.status, byOwner.body.message.agent_name]).toEqual([201, 'scout']);
    expect(await jobOf(byOwner.body.message.message_id)).toMatchObject({ status: 'queued', payload: { agent_name: 'Scout' } });
    const byA = await postTo(triageId, keys[A]!, { text: 'Total the new receipts.' });
    expect([byA.status, byA.body.message.agent_name]).toEqual([201, 'ledger']);
    expect(await jobOf(byA.body.message.message_id)).toMatchObject({ status: 'queued', payload: { agent_name: 'Ledger' } });

    // A people-only channel: stored, no agent, no job.
    const lounge = await req('POST', '/board/channels', keys[A]!, { name: 'lounge', agents: [] });
    expect(lounge.status).toBe(201);
    const chat = await postTo(lounge.body.channel.channel_id, keys[A]!, { text: 'Lunch at noon?' });
    expect(chat.status).toBe(201);
    expect(chat.body.message).toMatchObject({ agent_name: null, thread_root_id: null });
    expect(await jobOf(chat.body.message.message_id)).toBeUndefined();
    // A reply that names no agent in a thread without one stays unrouted, even where a lead agent exists.
    expect((await req('PATCH', `/board/channels/${lounge.body.channel.channel_id}`, keys[A]!, { agents: ['ledger'] })).status).toBe(200);
    const reply = await postTo(lounge.body.channel.channel_id, keys[A]!, { text: 'Yes.', thread_root_id: chat.body.message.message_id });
    expect([reply.status, reply.body.message.agent_name]).toEqual([201, null]);
    expect(await jobOf(reply.body.message.message_id)).toBeUndefined();
  });

  test('flag off: 403 feature_disabled', async () => {
    const off = await req('GET', '/board/channels', keys[A]!, undefined, FLAG_OFF_PROJECT);
    expect([off.status, off.body.code]).toEqual([403, 'feature_disabled']);
  });
});
