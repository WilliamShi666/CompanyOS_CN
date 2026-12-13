/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * stored general access (Drive-style Access Plan A2.12, AD47) leaves
 * workspace content (`memory/`, `apps/<slug>/`) to IAM on a read IAM opened
 * (`project.file.read`), but never a file the agent and skill scope hides
 * there (Strix review 3 of PR6f).
 *
 * After the switch, a version another writer lands (a sandbox, the import:
 * not the config change path) declares an agent `secret` whose `prompt_file`
 * is `memory/secret.md`, an agent `keeper` whose `prompt_file` is
 * `apps/site/keeper.md`, a skill `hidden` at `apps/site/skills/hidden` and a
 * skill `vault` at `memory/skills/vault`. The config change path refuses such
 * a declaration with `path_access` on (AD49, the last two describes): every
 * key the manifest names a file or folder with (imports, `prompt_file` of
 * agents and commands, skills, tools, environment dockerfiles, connector
 * specs), as the switch refuses such an agent prompt declared before it. A grant names each of them for one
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

const { CONFIG, LISTS, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { eq } = await import('drizzle-orm');
const { configVolumes, projects } = await import('@kortix/db');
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
 * The files that declare the content of CONTENT: an agent `secret` whose `prompt_file` is `memory/secret.md`, an agent
 * `keeper` whose `prompt_file` is `apps/site/keeper.md`, a skill `hidden` at `apps/site/skills/hidden` and a skill
 * `vault` at `memory/skills/vault`.
 */
function declarations(w: Workspace): Record<string, string> {
  return {
    'kortix.yaml': fx.fileAtHead(w, 'kortix.yaml')!.replace('  triage: skills/triage\n', '  triage: skills/triage\n  hidden: apps/site/skills/hidden\n  vault: memory/skills/vault\n'),
    'agents/secret.yaml': promptAgent('secret', 'memory/secret.md'),
    'agents/keeper.yaml': promptAgent('keeper', 'apps/site/keeper.md'),
  };
}
/** The four content paths {@link declarations} names. */
const DECLARED = ['apps/site/keeper.md', 'apps/site/skills/hidden', 'memory/secret.md', 'memory/skills/vault'];

/** The owner's config change that writes {@link declarations} through the config change path. */
async function declareContent(w: Workspace) {
  return call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: declare content',
    files: Object.entries(declarations(w)).map(([path, content]) => ({ path, content })),
    removes: [],
  });
}

/** {@link declarations} landed as another writer (a sandbox, the import) saves them: a new version, and the head moved to it. */
async function landDeclarations(w: Workspace): Promise<void> {
  const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, declarations(w));
  await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
}

/** A seeded workspace (general access stored) whose config declares CONTENT; CLOSED and OPEN, both with `project.file.read`. */
async function world2() {
  const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
  await landDeclarations(w);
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

describe('a declaration that names workspace content (AD49)', () => {
  test("after the switch, the owner's config change that points prompt_file at memory/ and apps/<slug>/ files and declares skills under both: 400 config_path_invalid naming each, nothing saved", async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    const head = fx.headOf(w);
    const r = await declareContent(w);
    expect([r.status, r.body.code, [...((r.body.paths as string[] | undefined) ?? [])].sort()]).toEqual([400, 'config_path_invalid', DECLARED]);
    expect(String(r.body.error)).toContain('workspace content');
    expect(fx.headOf(w)).toBe(head);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toBeNull();
  });

  test('a declaration the head already holds stays: a change that edits another file saves (200), and one that adds a new content declaration beside it is refused naming the new one alone', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    await landDeclarations(w);
    const edit = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: edit the skill', files: [{ path: 'skills/triage/SKILL.md', content: skillMd('triage').replace('synthetic', 'edited') }], removes: [],
    });
    expect([edit.status, edit.body.status]).toEqual([200, 'applied']);
    const more = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: one more', files: [{ path: 'agents/notes.yaml', content: promptAgent('notes', 'memory/notes.md') }], removes: [],
    });
    expect([more.status, more.body.code, more.body.paths]).toEqual([400, 'config_path_invalid', ['memory/notes.md']]);
  });

  test('an agent session that points its own prompt_file at memory/: 400 config_path_invalid, never held', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    const head = fx.headOf(w);
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    const r = await call(bearer, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: head, message: 'synthetic: a prompt in memory', files: [{ path: 'agents/writer.yaml', content: promptAgent('writer', 'memory/notes.md') }], removes: [],
    });
    expect([r.status, r.body.code, r.body.paths, r.body.held ?? null]).toEqual([400, 'config_path_invalid', ['memory/notes.md'], null]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('flag off: the same change is applied (200), and the head keeps the prompt_file lines', async () => {
    const w = await fx.workspace('on', { main: { ...CONFIG, ...CONTENT }, volume: { ...CONFIG, ...CONTENT } });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const r = await declareContent(w);
    expect([r.status, r.body.status ?? null, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toContain('prompt_file: memory/secret.md');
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

/** `root` with `entry` added to its top-level map `key`, which it adds when the root has none. */
const section = (root: string, key: string, entry: string) => (root.includes(`\n${key}:\n`) ? root.replace(`\n${key}:\n`, `\n${key}:\n${entry}`) : `${root}${key}:\n${entry}`);

/** One root change per key the manifest names a file with, each naming workspace content; the content it names. */
const KEY_CASES: Array<[key: string, edit: (root: string) => string, path: string]> = [
  ['an import', (root) => root.replace('  - agents/\n', '  - agents/\n  - memory/extra.yaml\n'), 'memory/extra.yaml'],
  ["a command's prompt_file", (root) => `${root}commands:\n  ship:\n    description: Synthetic.\n    prompt_file: memory/notes.md\n`, 'memory/notes.md'],
  ['a tool', (root) => `${root}tools:\n  lookup: apps/site/x.ts\n`, 'apps/site/x.ts'],
  ["an environment's dockerfile", (root) => `${root}environments:\n  base:\n    dockerfile: memory/base.containerfile\n`, 'memory/base.containerfile'],
  ["a connector's spec", (root) => root.replace('connectors:\n', 'connectors:\n  - slug: synthetic-crm\n    provider: openapi\n    spec: memory/crm.json\n'), 'memory/crm.json'],
  ["an extension's pi path", (root) => section(root, 'extensions', '  audit:\n    pi: memory/ext.ts\n'), 'memory/ext.ts'],
  ["an extension's pi source (the map form)", (root) => section(root, 'extensions', '  bundle:\n    pi:\n      source: apps/site/ext\n'), 'apps/site/ext'],
  ["an eval suite's config", (root) => section(root, 'evals', '  nightly:\n    config: memory/job.yaml\n'), 'memory/job.yaml'],
  ["an eval suite's tasks", (root) => section(root, 'evals', '  inline:\n    tasks: memory/tasks\n'), 'memory/tasks'],
];
/** The content files {@link KEY_CASES} name, beside CONTENT. */
const KEY_CONTENT: Record<string, string> = {
  'memory/extra.yaml': 'agents:\n  extra:\n    description: Synthetic.\n    prompt: You are extra.\n    tools: "*"\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n',
  'apps/site/x.ts': 'export default async function lookup() {\n  return "synthetic";\n}\n',
  'memory/base.containerfile': 'FROM ubuntu:24.04\n',
  'memory/crm.json': '{"openapi":"3.0.0","info":{"title":"synthetic","version":"1"},"paths":{}}\n',
  'memory/ext.ts': 'export default function synthetic() {}\n',
  'apps/site/ext/index.ts': 'export default function synthetic() {}\n',
  'memory/job.yaml': 'tasks:\n  - path: memory/tasks\n',
  'memory/tasks/one/task.toml': 'version = "1.0"\n',
};
/** The root with every case of {@link KEY_CASES} applied. */
const everyKeyRoot = (root: string) => KEY_CASES.reduce((text, [, edit]) => edit(text), root);
const rootChange = (w: Workspace, content: string, message: string) =>
  call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message, files: [{ path: 'kortix.yaml', content }], removes: [] });

describe('AD49 covers every key the manifest names a file or folder with', () => {
  test.each(KEY_CASES)("after the switch, a change that points %s at workspace content: 400 config_path_invalid naming it, nothing saved", async (_key, edit, path) => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...KEY_CONTENT });
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await rootChange(w, edit(root), 'synthetic: name content');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', [path]]);
    expect(String(r.body.error)).toContain('workspace content');
    expect([fx.headOf(w), fx.fileAtHead(w, 'kortix.yaml')]).toEqual([head, root]);
  });

  test('a head that names content with every key before the rule keeps it: an edit of another file saves (200)', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...KEY_CONTENT });
    const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': everyKeyRoot(fx.fileAtHead(w, 'kortix.yaml')!) });
    await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
    const edit = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: edit the skill', files: [{ path: 'skills/triage/SKILL.md', content: skillMd('triage').replace('synthetic', 'edited') }], removes: [],
    });
    expect([edit.status, edit.body.status, edit.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('flag off: the change that names content with every key is applied (200), and the head keeps it', async () => {
    const files = { ...CONFIG, ...CONTENT, ...KEY_CONTENT };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const root = everyKeyRoot(fx.fileAtHead(w, 'kortix.yaml')!);
    const r = await rootChange(w, root, 'synthetic: name content');
    expect([r.status, r.body.status ?? null, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(root);
  });
});

describe('AD49 compares declarations, not paths: a new reader of declared content is refused', () => {
  /** A seeded workspace whose head declares CONTENT (agent `secret` reads memory/secret.md), landed by another writer. */
  async function declared() {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    await landDeclarations(w);
    return w;
  }

  test('a second agent whose prompt_file is memory/secret.md, which agent secret declares: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await declared();
    const head = fx.headOf(w);
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: head, message: 'synthetic: a second reader', files: [{ path: 'agents/second.yaml', content: promptAgent('second', 'memory/secret.md') }], removes: [],
    });
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/secret.md']]);
    expect([fx.headOf(w), fx.fileAtHead(w, 'agents/second.yaml')]).toEqual([head, null]);
  });

  test('a command whose prompt_file is memory/secret.md: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await declared();
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await rootChange(w, `${root}commands:\n  ship:\n    description: Synthetic.\n    prompt_file: memory/secret.md\n`, 'synthetic: a command reads it');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/secret.md']]);
    expect(fx.headOf(w)).toBe(head);
  });

  test("the declaring agent's own file, edited with its prompt_file kept: 200 applied", async () => {
    const w = await declared();
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: edit secret', files: [{ path: 'agents/secret.yaml', content: promptAgent('secret', 'memory/secret.md').replace('Synthetic.', 'Edited.') }], removes: [],
    });
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toContain('description: Edited.');
  });
});
