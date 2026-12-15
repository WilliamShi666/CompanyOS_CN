import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AgentGrant } from '@kortix/db';
import type { Policy } from '../connectors/policy';
import * as realOperationRegistry from '../shared/operation-registry';
import type { Operation } from '../shared/operation-registry';
import * as realProjectPolicies from '../connectors/project-policies';
import * as realTeamAccess from '../iam/team-access';
import * as realEnforcedTrust from '../iam/enforced-session-trust';
import type { AppEnv } from '../types';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-111111111111';
const CALLER_ID = '22222222-2222-4222-8222-222222222222';

const op = (
  id: string,
  action = 'project.session.read',
  method = 'GET',
  exposure: Operation['exposure'] = 'agent',
): Operation => ({ id, action, exposure, method, summary: null, tags: [] });

let operation = op('sessions.tasks.list');
let routePath = '/v1/workspaces/:workspaceId/sessions/:sessionId/tasks';
let grant: AgentGrant = { agent: 'teammate', permissions: ['project.artifact.write'], connectors: 'all' };
let teamAllowed = true;
let trust: 'principal' | 'untrusted' = 'principal';
let projectPolicies: Policy[] = [];
let connectorPolicies: Policy[] = [];
let teamCalls: Array<{
  operationId: string;
  callerSessionId: string | null;
  routeSessionId: string | null;
  projectId: string | null;
}> = [];

mock.module('../shared/operation-registry', () => ({
  ...realOperationRegistry,
  requestOperation: () => ({ operation, path: routePath }),
  operationById: () => null,
}));

mock.module('../connectors/project-policies', () => ({
  ...realProjectPolicies,
  loadProjectPoliciesFor: async () => projectPolicies,
  loadPlatformConnectorRules: async () => ({ connectorPolicies, setPolicies: undefined }),
}));

mock.module('../iam/enforced-session-trust', () => ({
  ...realEnforcedTrust,
  enforcedSessionTrust: async () => trust,
}));

mock.module('../iam/team-access', () => ({
  ...realTeamAccess,
  teamAllowsOperation: async (input: typeof teamCalls[number]) => {
    teamCalls.push(input);
    return teamAllowed;
  },
}));

const { gateAgentOperation } = await import('./agent-operation-gate');

const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.set('authType', 'pat');
  c.set('sessionId', CALLER_ID);
  c.set('tokenProjectId', PROJECT_ID);
  c.set('agentGrant', grant);
  const answer = await gateAgentOperation(c);
  return answer ?? next();
});
app.all('*', (c) => c.json({ ok: true }));
app.onError((err, _c) => {
  if (err instanceof HTTPException) return err.getResponse();
  throw err;
});

const request = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};

describe('agent operation gate team exception', () => {
  beforeEach(() => {
    operation = op('sessions.tasks.list');
    routePath = '/v1/workspaces/:workspaceId/sessions/:sessionId/tasks';
    grant = { agent: 'teammate', permissions: ['project.artifact.write'], connectors: 'all' };
    teamAllowed = true;
    trust = 'principal';
    projectPolicies = [];
    connectorPolicies = [];
    teamCalls = [];
  });

  test('runs a narrow-permission teammate task operation when the team relation is verified', async () => {
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(result.status).toBe(200);
    expect(teamCalls).toEqual([{
      operationId: 'sessions.tasks.list',
      callerSessionId: CALLER_ID,
      routeSessionId: LEAD_ID,
      projectId: PROJECT_ID,
    }]);
  });

  test('refuses when the caller is not a verified member of that team', async () => {
    teamAllowed = false;
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      code: 'agent_scope_insufficient',
      source: 'agent_permissions',
      operation: 'sessions.tasks.list',
    });
  });

  test('never applies the team exception to an untrusted session', async () => {
    trust = 'untrusted';
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      code: 'agent_scope_insufficient',
      source: 'agent_permissions',
    });
  });

  test('a project policy block wins over team membership', async () => {
    projectPolicies = [{ match: 'kortix.sessions.tasks.list', action: 'block' }];
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ status: 403, operation: 'sessions.tasks.list' });
    expect(teamCalls).toHaveLength(0);
  });

  test("the kortix connector's base block wins over team membership", async () => {
    connectorPolicies = [{ match: 'sessions.tasks.list', action: 'block' }];
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ status: 403, operation: 'sessions.tasks.list' });
    expect(teamCalls).toHaveLength(0);
  });

  test('the exception only covers team operations, not ordinary actions outside the list', async () => {
    operation = op('secrets.list', 'project.secret.read');
    routePath = '/v1/workspaces/:workspaceId/secrets';
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/secrets`);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      code: 'agent_scope_insufficient',
      operation: 'secrets.list',
    });
    expect(teamCalls).toHaveLength(0);
  });

  test('an agent that already lists the action does not need the team exception', async () => {
    grant = { agent: 'teammate', permissions: ['project.session.read'], connectors: 'all' };
    teamAllowed = false;
    const result = await request('GET', `/v1/workspaces/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(result.status).toBe(200);
    expect(teamCalls).toHaveLength(0);
  });
});
