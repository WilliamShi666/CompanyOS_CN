import { beforeEach, describe, expect, mock, test } from 'bun:test';

let sessionAgentName: string | null = 'mykortix';
let selectedCalls = 0;
let compiledCalls = 0;

const realDb = await import('../../shared/db');
const { projectSessions } = await import('@kortix/db');
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () =>
            table === projectSessions
              ? [{ agentName: sessionAgentName, metadata: { repository_access: false } }]
              : [
                  {
                    repoUrl: 'https://example.test/repo.git',
                    defaultBranch: 'main',
                    manifestPath: 'kortix.yaml',
                    metadata: {},
                  },
                ],
        }),
      }),
    }),
  },
}));

const realCompile = await import('./compile-agent-config');
mock.module('./compile-agent-config', () => ({
  ...realCompile,
  resolveSelectedAgentConfigForSession: async (_p: unknown, agentName: string) => {
    selectedCalls++;
    throw new realCompile.CompileAgentConfigError(`Agent "${agentName}" is not declared.`, agentName);
  },
  resolveCompiledAgentConfigForSession: async () => {
    compiledCalls++;
    return '{"compiled":true}';
  },
}));

const { latestAgentConfigEtag } = await import('./session-reload');
const { buildMyKortixConfig } = await import('./my-kortix-agent');

const CALL = {
  projectId: '11111111-1111-4111-8111-111111111111',
  accountId: '22222222-2222-4222-8222-222222222222',
  sessionId: '33333333-3333-4333-8333-333333333333',
  baseRef: 'main',
} as const;

describe('latestAgentConfigEtag — My Kortix platform meta-agent', () => {
  beforeEach(() => {
    sessionAgentName = 'mykortix';
    selectedCalls = 0;
    compiledCalls = 0;
  });

  test('returns the My Kortix platform config etag without git manifest lookup or undeclared-agent failure', async () => {
    const etag = await latestAgentConfigEtag(CALL, { budgetMs: 1_000 });
    expect(etag).toBe(realCompile.agentConfigEtag(buildMyKortixConfig()));
    expect(selectedCalls).toBe(0);
    expect(compiledCalls).toBe(0);
  });
});
