/**
 * Regression (BUG-07): visiting `/admin/repo` (`GitView`) on a git-backed
 * workspace (`config_volume` off) must NOT send `GET /config/export` (which
 * answers `409 Conflict` `config_volume_off`). Only a workspace with
 * `config_volume` enabled reads `/config/export`.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix, type ConfigExportState, type KortixProject, type ProjectDetail } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';

const Passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
mock.module('../../../primitives/hint', () => ({ default: Passthrough }));
mock.module('../../../internal/lib/use-deployment-cli-install-command', () => ({
  useDeploymentCliInstallCommand: () => 'install kortix',
}));
mock.module('../../../internal/lib/use-project-can', () => ({
  useProjectCans: () => ({
    [PROJECT_ACTIONS.PROJECT_WRITE]: { allowed: true },
    [PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE]: { allowed: true },
    [PROJECT_ACTIONS.PROJECT_GITOPS_PUSH]: { allowed: true },
    [PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE]: { allowed: true },
  }),
}));

const { GitView } = await import('./git-view');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const makeProject = (projectId: string, configVolume: boolean): KortixProject => ({
  project_id: projectId,
  account_id: 'acc-synthetic',
  name: 'Synthetic Workspace',
  repo_url: 'https://github.com/example-org/synthetic.git',
  default_branch: 'main',
  manifest_path: 'kortix.yaml',
  status: 'active',
  metadata: {},
  experimental: { config_volume: configVolume } as KortixProject['experimental'],
  last_opened_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
});

const makeDetail = (project: KortixProject): ProjectDetail => ({
  project,
  git_connection: null,
  config: {
    is_kortix_repo: false,
    signals: {},
    manifest_raw: null,
    agent_discovery: 'declarative' as const,
    agents: [],
    skills: [],
    commands: [],
    env: { required: [], optional: [] },
  },
  file_count: 0,
  files: [],
});

const exportPayload: ConfigExportState = {
  status: 'ok',
  code: null,
  paused: false,
  paused_at: null,
  head_version_id: 'vc_00000000000000000000000002',
  last_version_id: 'vc_00000000000000000000000002',
  last_commit_sha: '3f9a2c1d0b8e7a6f5c4d3e2f1a0b9c8d7e6f5a4b',
  up_to_date: true,
  next_attempt_at: null,
  updated_at: '2026-12-06T22:00:00.000Z',
  branch: 'kortix',
};

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mounted: ReactTestRenderer[] = [];
let requestedPaths: string[] = [];

beforeEach(() => {
  requestedPaths = [];
  configureKortix({
    backendUrl: 'http://api.test/v1',
    getToken: async () => 'tok',
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      requestedPaths.push(path);
      if (path.endsWith('/config/export')) {
        if (path.includes('proj-git')) {
          return Response.json(
            { status: 'refused', http_status: 409, code: 'config_volume_off', error: 'Workspace keeps its config in git.' },
            { status: 409 },
          );
        }
        return Response.json(exportPayload, { status: 200 });
      }
      if (path.endsWith('/branches')) return Response.json({ branches: [{ name: 'main' }] });
      return Response.json({});
    },
  });
});

afterEach(async () => {
  await act(async () => {
    for (const r of mounted.splice(0)) r.unmount();
  });
});

async function mountFor(project: KortixProject) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(qk.project.summary(project.project_id), project);
  client.setQueryData(qk.project.detail(project.project_id), makeDetail(project));
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      createElement(QueryClientProvider, { client }, createElement(GitView, { projectId: project.project_id })),
    );
    await settle(60);
  });
  mounted.push(renderer);
  return { client, renderer };
}

describe('GitView — /config/export gate on config_volume', () => {
  test('fires zero GET /config/export requests when config_volume is off', async () => {
    const project = makeProject('proj-git', false);
    const { client } = await mountFor(project);
    expect(requestedPaths.filter((p) => p.endsWith('/config/export'))).toEqual([]);
    client.clear();
  });

  test('reads GET /config/export when config_volume is on', async () => {
    const project = makeProject('proj-vol', true);
    const { client } = await mountFor(project);
    expect(requestedPaths.filter((p) => p.endsWith('/config/export'))).toEqual(['/v1/workspaces/proj-vol/config/export']);
    client.clear();
  });
});
