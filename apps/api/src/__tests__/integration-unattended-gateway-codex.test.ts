import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accountSecretGrants, accountSecretResources, projectSessions, serviceAccounts, sessionProviderSecretPools, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { createInternalGatewayRoutes } from '../llm-gateway/internal-routes';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { encryptAccountSecret } from '../secrets/account-resource';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const internalToken = 'synthetic-internal-gateway-token-for-db-test';
const owner = crypto.randomUUID();
const model = 'codex/gpt-6.2-sol';
let workspace: SeededProject;
let otherWorkspace: SeededProject;
let agentId: string;
let sessionId: string;
let token: string;
let sharedId: string;
let privateId: string;
let otherWorkspaceId: string;
let app: ReturnType<typeof createInternalGatewayRoutes>;

async function login(projectId: string, label: string, accessMode: 'project' | 'members', active = true) {
  const [row] = await db.insert(accountSecretResources).values({
    accountId: workspace.account_id, projectId, label, accessMode, active,
    consumer: 'llm_gateway', strategy: 'runtime', providerId: 'codex', name: 'CODEX_AUTH_JSON',
    valueEnc: encryptAccountSecret(workspace.account_id, JSON.stringify({ openai: { access: `${label}-token` } })),
    createdBy: owner,
  }).returning({ id: accountSecretResources.secretId });
  return row!.id;
}

beforeAll(async () => {
  workspace = await seedProject('unattended-gateway');
  otherWorkspace = await seedProject('unattended-gateway-neighbor', { accountId: workspace.account_id });
  const accountId = workspace.account_id;
  const projectId = workspace.project_id;
  await insertIntoView(db, accountMembers, [{ accountId, userId: owner, accountRole: 'owner', isSuperAdmin: false }]);
  sessionId = await seedSession(workspace, owner);
  await db.update(projectSessions).set({ origin: 'trigger' }).where(eq(projectSessions.sessionId, sessionId));
  agentId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'scheduled-agent' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active' });
  token = (await createAccountToken({ accountId, projectId, userId: agentId, serviceAccountId: agentId,
    sessionId, onBehalfOfUserId: null, name: 'synthetic-trigger-token' })).secretKey;
  sharedId = await login(projectId, 'shared', 'project');
  privateId = await login(projectId, 'member-only', 'members');
  otherWorkspaceId = await login(otherWorkspace.project_id, 'neighbor', 'project');
  await login(projectId, 'inactive', 'project', false);
  await db.insert(accountSecretGrants).values({ accountId, secretId: privateId, userId: owner, grantedBy: owner });

  const previous = process.env.GATEWAY_INTERNAL_TOKEN;
  process.env.GATEWAY_INTERNAL_TOKEN = internalToken;
  try { app = createInternalGatewayRoutes(); }
  finally {
    if (previous === undefined) delete process.env.GATEWAY_INTERNAL_TOKEN;
    else process.env.GATEWAY_INTERNAL_TOKEN = previous;
  }
});

afterAll(async () => {
  if (sessionId) await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
  await removeSeeded([otherWorkspace, workspace].filter(Boolean));
});

async function post(path: string, body: unknown) {
  const response = await app.request(path, { method: 'POST',
    headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function resolveWithToken() {
  const { principal } = await post('/authenticate', { token });
  expect(principal).toMatchObject({ userId: agentId, sessionId, personalUserId: null });
  return post('/resolve-upstream', { principal, model });
}

test('an unattended session resolves only the workspace-shared Codex login', async () => {
  const { candidates, resolutionError } = await resolveWithToken();
  expect(resolutionError).toBeUndefined();
  expect(candidates.map((candidate: { poolSecretId: string }) => candidate.poolSecretId)).toEqual([sharedId]);
});

test('a selected pool still excludes member-only and neighboring workspace credentials', async () => {
  await db.insert(sessionProviderSecretPools).values({ sessionId, providerId: 'codex',
    secretIds: [privateId, otherWorkspaceId, sharedId] });
  try {
    const { candidates, resolutionError } = await resolveWithToken();
    expect(resolutionError).toBeUndefined();
    expect(candidates.map((candidate: { poolSecretId: string }) => candidate.poolSecretId)).toEqual([sharedId]);
  } finally {
    await db.delete(sessionProviderSecretPools).where(eq(sessionProviderSecretPools.sessionId, sessionId));
  }
});

test('a workspace key that names an agent but has no session cannot use the shared login', async () => {
  const { secretKey } = await createAccountToken({ accountId: workspace.account_id, projectId: workspace.project_id,
    userId: agentId, serviceAccountId: agentId, name: 'synthetic-workspace-key' });
  const { principal } = await post('/authenticate', { token: secretKey });
  expect(principal).toMatchObject({ userId: agentId });
  expect(principal.sessionId).toBeUndefined();
  expect(await post('/resolve-upstream', { principal, model })).toMatchObject({
    candidates: [], resolutionError: { code: 'provider_not_connected' },
  });
});

test('a disabled agent cannot resolve the shared login', async () => {
  await db.update(serviceAccounts).set({ status: 'disabled' }).where(eq(serviceAccounts.serviceAccountId, agentId));
  try {
    const result = await resolveWithToken();
    expect(result).toMatchObject({ candidates: [], resolutionError: { code: 'provider_not_connected' } });
  } finally {
    await db.update(serviceAccounts).set({ status: 'active' }).where(eq(serviceAccounts.serviceAccountId, agentId));
  }
});
