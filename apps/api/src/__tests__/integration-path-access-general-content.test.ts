/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * stored general access (Drive-style Access Plan A2.12, AD47) leaves
 * workspace content (`memory/`, `apps/<slug>/`) to IAM on a read IAM opened
 * (`project.file.read`), but never a file the agent and skill scope hides
 * there (Strix review 3 of PR6f).
 *
 * After the switch, the owner's config change declares an agent `secret`
 * whose `prompt_file` is `memory/secret.md`, an agent `keeper` whose
 * `prompt_file` is `apps/site/keeper.md`, a skill `hidden` at
 * `apps/site/skills/hidden` and a skill `vault` at `memory/skills/vault`: the
 * change path applies it (a valid declaration can name content; the switch
 * refuses such a prompt declared before it). A grant names each of them for one
 * member (OPEN), so IAM closes them to every other member (CLOSED); both
 * hold `project.file.read`. CLOSED gets 404 for each such file (read and raw
 * read), does not see it in a listing, and cannot take an archive that holds
 * it; OPEN reads all of it. A content file no declaration names
 * (`apps/site/index.html`, `memory/notes.md`, `apps/plain/index.html`)
 * follows IAM for both, and CLOSED takes the archive of `apps/plain`. Every
 * fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-general-content-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-path-access-general-content'));
afterAll(() => world.teardown());

const READS_FILES = ['project.read', 'project.file.read'];
const skillMd = (name: string) => `---\nname: ${name}\ndescription: synthetic\n---\n\n# ${name}\n`;
const promptAgent = (name: string, prompt: string) =>
  `agents:\n  ${name}:\n    description: Synthetic.\n    prompt_file: ${prompt}\n    tools: "*"\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n`;

/** Workspace content on the volume before the switch: two prompts, two skill folders, and two files no declaration will name. */
const CONTENT: Record<string, string> = {
  'memory/secret.md': 'You are secret. A synthetic prompt.\n',
  'apps/site/keeper.md': 'You are keeper. A synthetic prompt.\n',
  'apps/site/skills/hidden/SKILL.md': skillMd('hidden'),
  'apps/site/skills/hidden/references/notes.md': 'Synthetic reference.\n',
  'memory/skills/vault/SKILL.md': skillMd('vault'),
  'apps/site/index.html': '<p>synthetic</p>\n',
  'memory/notes.md': 'Synthetic notes.\n',
  'apps/plain/index.html': '<p>synthetic plain</p>\n',
};

/** The files of what IAM closes to CLOSED. */
const SCOPED = ['memory/secret.md', 'apps/site/keeper.md', 'apps/site/skills/hidden/SKILL.md', 'apps/site/skills/hidden/references/notes.md', 'memory/skills/vault/SKILL.md'];
/** Content no declaration names: IAM decides it. */
const PLAIN = ['apps/site/index.html', 'memory/notes.md', 'apps/plain/index.html'];

/**
 * The owner's config change that declares the content of CONTENT after the switch: an agent `secret` whose
 * `prompt_file` is `memory/secret.md`, an agent `keeper` whose `prompt_file` is `apps/site/keeper.md`, a skill
 * `hidden` at `apps/site/skills/hidden` and a skill `vault` at `memory/skills/vault`.
 */
async function declareContent(w: Workspace) {
  const root = fx.fileAtHead(w, 'kortix.yaml')!.replace('  triage: skills/triage\n', '  triage: skills/triage\n  hidden: apps/site/skills/hidden\n  vault: memory/skills/vault\n');
  return call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: declare content',
    files: [
      { path: 'kortix.yaml', content: root },
      { path: 'agents/secret.yaml', content: promptAgent('secret', 'memory/secret.md') },
      { path: 'agents/keeper.yaml', content: promptAgent('keeper', 'apps/site/keeper.md') },
    ],
    removes: [],
  });
}

/** A seeded workspace (general access stored) whose config declares CONTENT; CLOSED and OPEN, both with `project.file.read`. */
async function world2() {
  const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
  const declared = await declareContent(w);
  expect([declared.status, declared.body.status ?? null]).toEqual([200, 'applied']);
  const closed = await personWithId(w, { actions: READS_FILES }, 'closed');
  const open = await personWithId(w, { actions: READS_FILES }, 'open');
  for (const [resourceType, resourceId] of [['agent', 'secret'], ['agent', 'keeper'], ['skill', 'hidden'], ['skill', 'vault']] as const) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: open.userId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  const as = (bearer: string): Workspace => ({ ...w, token: bearer });
  return { w, closed: as(closed.bearer), open: as(open.bearer) };
}

const files = (w: Workspace) => `/v1/projects/${w.projectId}/files`;
const q = encodeURIComponent;
const read = async (as: Workspace, path: string) => (await call(as, 'GET', `${files(as)}/content?path=${q(path)}`)).status;
const raw = async (as: Workspace, path: string) => (await call(as, 'GET', `${files(as)}/raw?path=${q(path)}`)).status;
const listed = async (as: Workspace, folder: string) => {
  // A recursive list answers an array of files; a directory page answers `{ entries }`.
  const r = await call(as, 'GET', `${files(as)}?path=${q(folder)}`);
  const body = r.body as unknown;
  const rows = (Array.isArray(body) ? body : ((body as { entries?: unknown[] }).entries ?? [])) as Array<{ path?: string; name?: string }>;
  return { status: r.status, entries: rows.map((e) => e.path ?? e.name ?? '').sort() };
};
const archive = async (as: Workspace, folder: string) => (await call(as, 'GET', `${files(as)}/archive?path=${q(folder)}`)).status;

describe('stored general access and workspace content the scope hides (Strix review 3)', () => {
  test('CLOSED: a closed agent prompt or skill file under memory/ or apps/<slug>/ → 404 (read, raw); OPEN reads it (200); content no declaration names follows IAM for both (200)', async () => {
    const { closed, open } = await world2();
    for (const path of SCOPED) {
      expect(`${path} ${await read(closed, path)} ${await raw(closed, path)}`).toBe(`${path} 404 404`);
      expect(`${path} ${await read(open, path)} ${await raw(open, path)}`).toBe(`${path} 200 200`);
    }
    for (const path of PLAIN) {
      expect(`${path} ${await read(closed, path)} ${await raw(closed, path)}`).toBe(`${path} 200 200`);
      expect(`${path} ${await read(open, path)}`).toBe(`${path} 200`);
    }
  });

  test('CLOSED: a listing of memory/, apps/site/ and their skill folders leaves the hidden files out; OPEN lists them; the plain content stays listed for both', async () => {
    const { closed, open } = await world2();
    const memoryClosed = await listed(closed, 'memory');
    const memoryOpen = await listed(open, 'memory');
    expect(memoryClosed.status).toBe(200);
    expect(memoryOpen.status).toBe(200);
    expect(memoryClosed.entries.some((p) => p.endsWith('secret.md'))).toBe(false);
    expect(memoryOpen.entries.some((p) => p.endsWith('secret.md'))).toBe(true);
    expect(memoryClosed.entries.some((p) => p.endsWith('notes.md'))).toBe(true);
    const siteClosed = await listed(closed, 'apps/site');
    const siteOpen = await listed(open, 'apps/site');
    expect(siteClosed.entries.some((p) => p.endsWith('keeper.md'))).toBe(false);
    expect(siteOpen.entries.some((p) => p.endsWith('keeper.md'))).toBe(true);
    expect(siteClosed.entries.some((p) => p.endsWith('index.html'))).toBe(true);
    // The closed skill folders themselves.
    expect((await listed(closed, 'apps/site/skills/hidden')).entries).toEqual([]);
    expect((await listed(closed, 'memory/skills/vault')).entries).toEqual([]);
    expect((await listed(open, 'apps/site/skills/hidden')).entries.some((p) => p.endsWith('SKILL.md'))).toBe(true);
  });

  test('CLOSED: an archive of a closed skill folder, or of a folder that holds a hidden file, is refused; OPEN takes each (200); an archive of plain content is 200 for CLOSED', async () => {
    const { closed, open } = await world2();
    for (const folder of ['apps/site/skills/hidden', 'memory/skills/vault', 'apps/site', 'memory']) {
      expect(`${folder} ${await archive(closed, folder) === 200 ? 'served' : 'refused'}`).toBe(`${folder} refused`);
      expect(`${folder} ${await archive(open, folder)}`).toBe(`${folder} 200`);
    }
    // A content folder that holds no hidden file follows IAM.
    expect(await archive(closed, 'apps/plain')).toBe(200);
  });
});

describe('a declaration that names workspace content (which is true on the current tree)', () => {
  test("after the switch, the owner's config change that points prompt_file at memory/ and apps/<slug>/ files and declares skills under both is applied (200): a valid declaration can name content; the head keeps the prompt_file lines", async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    const r = await declareContent(w);
    expect([r.status, r.body.status ?? null, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toContain('prompt_file: memory/secret.md');
    expect(fx.fileAtHead(w, 'agents/keeper.yaml')).toContain('prompt_file: apps/site/keeper.md');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('vault: memory/skills/vault');
  });

  test('the switch refuses a workspace whose agent declares a prompt_file under memory/ or apps/<slug>/ before it: 400 config_path_invalid naming both prompts', async () => {
    const before = {
      ...CONFIG,
      ...CONTENT,
      'agents/secret.yaml': promptAgent('secret', 'memory/secret.md'),
      'agents/keeper.yaml': promptAgent('keeper', 'apps/site/keeper.md'),
    };
    const w = await fx.workspace('on', { main: before, volume: before });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const r = await world.operatorPut(w.projectId, 'path_access', true);
    expect([r.status, r.body.code ?? null, [...((r.body.paths as string[] | undefined) ?? [])].sort()]).toEqual([400, 'config_path_invalid', ['apps/site/keeper.md', 'memory/secret.md']]);
  });
});
