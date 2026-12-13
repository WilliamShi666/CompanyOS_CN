/**
 * What a config path is (Config Volume Plan P3.2): the files of a workspace
 * repository that move to its config volume. Every other file is workspace
 * content, which plan task P6.1 moves to the Drive.
 *
 * The rule: a path a config reader needs is a config path. Each path has one
 * class ({@link ConfigPathClass}), matched case-sensitively from the
 * repository root (git paths are case-sensitive, and so is every reader):
 *
 * - `manifest`: the manifest names of the `manifest_path` stem (`.yaml`,
 *   `.yml`, legacy `.toml`), and the root `kortix.yaml` / `kortix.yml`, which
 *   the eval reader reads by name (`evals/config.ts` `readManifestEvals`).
 * - `convention`: the root `AGENTS.md` and `CLAUDE.md`, and every file under
 *   the fixed folders `agents/`, `skills/`, `workflows/`, `tools/`, `evals/`,
 *   `prompts/`, `commands/`, `connectors/`, `triggers/` and the legacy harness
 *   folders `harnesses/opencode/` and `.kortix/opencode/`, and a path that is
 *   one of those folder names itself (a file, symlink or gitlink).
 * - `reference`: a file, or every file under a folder, that the manifest or
 *   a row of the workspace names ({@link ConfigReferences}). The git half of
 *   the import (`git-import.ts`) collects them with each reader's own
 *   resolver: the merged manifest (imports, `prompt_file`, skill folders,
 *   tool modules, environment `dockerfile`, connector `spec`), the eval
 *   suites (`resolveSuite`), the legacy conversion (`config_dir`, the files
 *   it reads), a Postman `spec` (`resolvePostmanSource`) and the sandbox
 *   template rows (`dockerfile_path`).
 * - `closure`: a file the release builder lists for an agent of the manifest
 *   (`agentReleaseFiles`, `repo-agent` scope, every agent): a tool module's
 *   imports, the module-resolution files from its folder up to the root, a
 *   local pi package, and every path a skill's text files link to.
 *
 * `memory/` (agent memory) and `apps/<slug>/` (app source) are content. A
 * path there that has a class above is not dropped: {@link isContentPath}
 * names it, and the import refuses the workspace.
 */

import { CONFIG_PATH_CONTROL_CHARACTER } from '@kortix/api-contract';
import { CONFIG_FOLDERS, type ConfigFolder, canonicalTreePath, configFolderOf, configRelativePath as relative } from '../../shared/config-folders';

/**
 * The fixed config folders ({@link CONFIG_FOLDERS}) and the folder a path is
 * in ({@link configFolderOf}) live in shared/config-folders.ts, so the path
 * access rule (iam/path-access.ts) reads the same list. Every file under one
 * is config, and so is a file named as one.
 */
export { CONFIG_FOLDERS, type ConfigFolder, configFolderOf };

const ROOT_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/** Why a path is config. */
export type ConfigPathClass = 'manifest' | 'convention' | 'reference' | 'closure';

export const CONFIG_PATH_CLASSES: readonly ConfigPathClass[] = ['manifest', 'convention', 'reference', 'closure'];

/** Files and folders the manifest (or a row of the workspace) names, as repository-relative paths. */
export interface ConfigReferences {
  files: ReadonlySet<string>;
  /** Folder paths with no trailing slash: every file under one is config. */
  folders: readonly string[];
}

export const NO_CONFIG_REFERENCES: ConfigReferences = { files: new Set(), folders: [] };

export interface ConfigPathRules {
  /** The project's `manifest_path` (default `kortix.yaml`). */
  manifestPath?: string | null;
  references?: ConfigReferences;
  /** The files the release builder lists for any agent (`agentReleaseFiles`). */
  closure?: ReadonlySet<string>;
}

/** The manifest names: `<stem>.yaml`, `<stem>.yml`, `<stem>.toml` of `manifestPath`, and the root `kortix.yaml` / `kortix.yml`. */
function manifestNames(manifestPath: string | null | undefined): string[] {
  const stem = (relative(manifestPath?.trim() || 'kortix.yaml') ?? 'kortix.yaml').replace(/\.(toml|ya?ml)$/i, '');
  return [`${stem}.yaml`, `${stem}.yml`, `${stem}.toml`, 'kortix.yaml', 'kortix.yml'];
}

/**
 * The paths a reader opens by name whatever the manifest says: the manifest
 * names and the fixed folders (no trailing slash). With the files and folders
 * the manifest references, these are the paths a symlink must not stand in
 * for (`git-import.ts`).
 */
export function fixedConfigPaths(manifestPath: string | null | undefined): string[] {
  return [...new Set([...manifestNames(manifestPath), ...CONFIG_FOLDERS])];
}

/**
 * The config paths by name alone, as {@link isConfigPath} decides them with
 * no references and no closure: `files`, the manifest names and the root
 * files that are not content, and the fixed folders' own paths (a file named
 * as a fixed folder is config, {@link configFolderOf}); `folders`, the fixed
 * folders with no trailing slash. Such a path is config exactly when `files`
 * holds it or it is under one of `folders`.
 */
export function configPathsByName(manifestPath: string | null | undefined): { files: string[]; folders: string[] } {
  return {
    files: [...new Set([...manifestNames(manifestPath), ...ROOT_FILES, ...CONFIG_FOLDERS])].filter((path) => !isContentPath(path)),
    folders: [...CONFIG_FOLDERS],
  };
}

/**
 * True for workspace content that a config reader must never need: anything
 * under `memory/`, and anything under `apps/<slug>/` (a file directly in
 * `apps/` is no app's).
 */
export function isContentPath(path: string): boolean {
  const p = relative(path);
  if (!p) return false;
  return p.startsWith('memory/') || (p.startsWith('apps/') && p.split('/').length >= 3);
}

/**
 * True for workspace content ({@link isContentPath}), or a folder whose every
 * path is content (`memory`, `apps/<slug>`), in any form (a leading `/` or
 * `./`, a trailing `/`). No config level opens it ({@link levelOpensPath}
 * says no to it too): the test of a view-mode session's config versions
 * (projects/routes/config-versions.ts).
 */
export function isWorkspaceContent(path: string): boolean {
  const p = canonicalTreePath(path);
  return isContentPath(p) || isContentPath(`${p}/child`);
}

/**
 * The class of `path` under `rules`, or null when no reader needs it. It does
 * not look at {@link isContentPath}: the caller decides what a content path
 * with a class means.
 */
export function configPathClass(path: string, rules: ConfigPathRules = {}): ConfigPathClass | null {
  const p = relative(path);
  if (!p) return null;
  if (manifestNames(rules.manifestPath).includes(p)) return 'manifest';
  // A path that IS a fixed folder's name (a file, symlink or gitlink named
  // `agents`, `skills`, …) is config too: it stands where a reader looks.
  if (ROOT_FILES.has(p) || configFolderOf(p) !== null) return 'convention';
  const refs = rules.references ?? NO_CONFIG_REFERENCES;
  if (refs.files.has(p) || refs.folders.some((folder) => p.startsWith(`${folder}/`))) return 'reference';
  if (rules.closure?.has(p)) return 'closure';
  return null;
}

/** True when `path` is a config path: it has a class and is not content. */
export function isConfigPath(path: string, rules: ConfigPathRules = {}): boolean {
  return !isContentPath(path) && configPathClass(path, rules) !== null;
}

/**
 * Whether a config level may open `path` to a reader without
 * `project.file.read` (a config grant, or the role rule of a member): a
 * config path under `rules` ({@link isConfigPath}, the test check 1 of the
 * config write path refuses a new path by), or a folder that holds config
 * paths only (a folder the manifest references). Every other path of the
 * config volume (`docs/open.md`, which the manifest does not name) is the
 * project folder's (`/Project`, where the project folder import copies every
 * path that is no config path), and so is workspace content: no level opens
 * it. `rules`: the served manifest's (`levelReadRules`,
 * lib/config-volume-head.ts). Any form of path (a leading `/` or `./`, a
 * trailing `/`). The one test of the Files tree (projects/config-tree.ts),
 * the raw file routes' gate and read scope (lib/http-project-access.ts,
 * lib/project-resources.ts) and every history read in view mode
 * (lib/workspace-git-access.ts `viewHistoryHides`).
 */
export function levelOpensPath(path: string, rules: ConfigPathRules): boolean {
  const p = canonicalTreePath(path);
  return p !== '' && (isConfigPath(p, rules) || isConfigPath(`${p}/child`, rules));
}

function table(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The entries of a list (`connectors`); nothing for any other shape. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A value that names no repository path: a URL, an `npm:` pin, any other `scheme:` value. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** A repository path as a reference, `./` removed; null for a URL, an absolute path, `..`, or a path that names nothing. */
export function referencePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim().replace(/\/+$/, '');
  if (SCHEME.test(path) || path.startsWith('/')) return null;
  return relative(path);
}

/**
 * The repository path a file read opens for `value`, a manifest key's value:
 * {@link canonicalTreePath}, the one normalizer of both config stores (the
 * git store's `normalizeTreePath`, the config volume's `volumeReadPath`), so
 * `memory//job.yaml`, `./memory/job.yaml`, `memory/./job.yaml` and
 * `memory/job.yaml/` open `memory/job.yaml`. Space around it is trimmed, as
 * `safeRepoPath` (prompt files, tools) and the Dockerfile reader
 * (`sanitizeRelPath`) trim it. Null for a value no store opens: a URL or
 * other `scheme:` value, a leading `/`, a `..` segment ({@link isCanonicalPath}
 * refuses those when new: pi and the release builder resolve them).
 */
export function openedPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || SCHEME.test(trimmed) || trimmed.startsWith('/')) return null;
  const path = canonicalTreePath(trimmed);
  return path && !path.split('/').includes('..') ? path : null;
}

/**
 * True when `value` is a repository path written as every reader opens it,
 * so no reader opens another file than the one it names: from the
 * repository root, no space around it, no empty, `.` or `..` segment (no
 * `//`, leading `./`, `/./`, leading or trailing `/`), no `\`, no control
 * character, no percent-encoded byte, no `?` or `#`. With `folderSlash` (an
 * import: a folder import ends in `/`, manifest-schema `IMPORT_PATH_PATTERN`)
 * one trailing `/` is allowed. The rule of a `manifest_path`
 * (`manifestPathRefusal`, shared/config-folders.ts), plus what a URL decoder
 * (`%2F`) and the release builder (`?`, `#`: `resolveRelative`,
 * config-releases/release-tree.ts) read otherwise.
 */
export function isCanonicalPath(value: string, folderSlash = false): boolean {
  const body = folderSlash && value.endsWith('/') ? value.slice(0, -1) : value;
  return (
    body !== '' &&
    body === body.trim() &&
    body.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    !/[\\?#]|%[0-9a-f]{2}/i.test(body) &&
    !CONFIG_PATH_CONTROL_CHARACTER.test(body)
  );
}

/** A connector `spec` that is a repository path (not a URL), with its provider. */
export function repositorySpecs(raw: Record<string, unknown>): Array<{ provider: string | null; spec: string }> {
  return list(raw.connectors).flatMap((entry) => {
    const t = table(entry);
    const spec = referencePath(t?.spec);
    return spec ? [{ provider: typeof t?.provider === 'string' ? t.provider : null, spec }] : [];
  });
}

/**
 * The agents of a merged manifest document (`raw`) by the file each names as
 * its `prompt_file` (a repository path, as {@link configReferences} reads it):
 * file → agent names. That file is its agent's for the write decision (AD20,
 * AD28), wherever it lives.
 */
export function promptFileAgents(raw: Record<string, unknown>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const [name, entry] of Object.entries(table(raw.agents) ?? {})) {
    const file = referencePath(table(entry)?.prompt_file);
    if (file) owners.set(file, [...(owners.get(file) ?? []), name]);
  }
  return owners;
}

/**
 * A repository path a manifest key names: the key (`commands.ship.prompt_file`,
 * a list entry by its `slug`: `connectors.crm.spec`), the path, and whether
 * it names a folder or may name one (a skill, a pi package, eval tasks).
 */
export interface ConfigReference {
  key: string;
  /** The path a file read opens ({@link openedPath}). */
  path: string;
  folder: boolean;
  /** The value as the manifest writes it (`memory//job.yaml`). */
  value: string;
}

/**
 * The sections whose references {@link configReferences} classifies as config
 * paths (Config Volume Plan P3.2). The git import adds the eval suites, the
 * template Dockerfiles and the legacy folder with their readers' own
 * resolvers (config-source/git-import.ts `referencesAt`).
 */
const CLASSIFIED_SECTIONS = new Set(['imports', 'agents', 'commands', 'skills', 'tools', 'environments', 'connectors']);

/** One value a walked key holds: the key, the value as written, and whether it names a folder or may name one. */
type WalkVisit = (key: string, value: unknown, folder: boolean) => void;

/**
 * The one walk of every manifest key that names a repository file or
 * folder, in a merged manifest document (`raw`, imports resolved): the
 * imported files (`importFiles`, key `imports`), the `prompt_file` of agents
 * and commands, skill folders, tool modules, environment and template
 * `dockerfile`s, connector `spec`s, pi package sources of extensions (a
 * path, or `{ source }`), eval suite `config` files and `tasks` / `datasets`
 * folders, and a legacy manifest's OpenCode folder (`legacyOpencodeDir`).
 * A remote eval source (`git_url`) is a path in another repository: not
 * visited. The schema-driven test (config-paths.test.ts) fails when a
 * repository path field of the manifest schema is missing here.
 */
function walkManifest(raw: Record<string, unknown>, importFiles: readonly string[], legacyOpencodeDir: string | null, visit: WalkVisit): void {
  const entries = (value: unknown) => Object.entries(table(value) ?? {});
  /** A list's entries by name: the `slug`, else the index (a reorder keeps a slug's key). */
  const named = (value: unknown) => list(value).map((entry, index) => [typeof table(entry)?.slug === 'string' ? (table(entry)!.slug as string) : String(index), table(entry)] as const);
  for (const path of importFiles) visit('imports', path, false);
  for (const key of ['agents', 'commands']) for (const [name, entry] of entries(raw[key])) visit(`${key}.${name}.prompt_file`, table(entry)?.prompt_file, false);
  for (const [name, value] of entries(raw.skills)) visit(`skills.${name}`, value, true);
  for (const [name, value] of entries(raw.tools)) visit(`tools.${name}`, value, false);
  for (const [name, entry] of entries(raw.environments)) visit(`environments.${name}.dockerfile`, table(entry)?.dockerfile, false);
  for (const [name, entry] of named(raw.connectors)) visit(`connectors.${name}.spec`, entry?.spec, false);
  for (const [name, entry] of entries(raw.extensions)) {
    const pi = table(entry)?.pi;
    visit(`extensions.${name}.pi`, table(pi) ? table(pi)!.source : pi, true);
  }
  for (const [name, entry] of entries(raw.evals)) {
    const suite = table(entry);
    visit(`evals.${name}.config`, suite?.config, false);
    for (const kind of ['tasks', 'datasets']) {
      const sources = typeof suite?.[kind] === 'string' ? [suite[kind]] : list(suite?.[kind]);
      for (const source of sources) if (!table(source)?.git_url) visit(`evals.${name}.${kind}`, table(source) ? table(source)!.path : source, true);
    }
  }
  for (const [slug, entry] of named(raw.sandboxes)) visit(`sandboxes.${slug}.dockerfile`, entry?.dockerfile, false);
  for (const [slug, entry] of named(table(raw.sandbox)?.templates)) visit(`sandbox.templates.${slug}.dockerfile`, entry?.dockerfile, false);
  if (legacyOpencodeDir) visit('opencode.config_dir', legacyOpencodeDir, true);
}

/**
 * Every repository path a merged manifest document (`raw`, imports resolved)
 * names ({@link walkManifest}), with the key that names it, the value as
 * written, and the path a file read opens for it ({@link openedPath}:
 * `memory//job.yaml` is recorded as `memory/job.yaml`). A value no store
 * opens (a URL, an `npm:` pin, a leading `/`, `..`) names nothing here.
 * The walk of {@link contentDeclarations}.
 */
export function manifestReferences(raw: Record<string, unknown>, importFiles: readonly string[] = [], legacyOpencodeDir: string | null = null): ConfigReference[] {
  const out: ConfigReference[] = [];
  walkManifest(raw, importFiles, legacyOpencodeDir, (key, value, folder) => {
    const path = openedPath(value);
    if (path) out.push({ key, path, folder, value: value as string });
  });
  return out;
}

/**
 * The values of the walked keys ({@link walkManifest}) and of the document's
 * declared `imports` that are repository paths not written as every reader
 * opens them ({@link isCanonicalPath}): (key, value) pairs, the value as
 * written. A URL or other `scheme:` value, and a blank one, is no repository
 * path. With `path_access` on, a change may not add such a pair
 * (config-source/apply-change.ts `contentDeclarationRefusal`).
 */
export function misspelledReferences(raw: Record<string, unknown>): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const visit = (key: string, value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || SCHEME.test(value.trim())) return;
    if (!isCanonicalPath(value, key === 'imports')) out.push({ key, value });
  };
  walkManifest(raw, [], null, visit);
  for (const value of list(raw.imports)) visit('imports', value);
  return out;
}

/**
 * The declarations of workspace content (`memory/`, `apps/<slug>/`,
 * {@link isContentPath}) a merged manifest document (`raw`, its imported files
 * `importFiles`, a legacy manifest's `legacyOpencodeDir`) makes: each
 * {@link manifestReferences} pair whose path is content, or names a folder
 * whose files are (`memory/skills/x`, `apps/site`, `apps`). Sorted by key,
 * then path. The rule of Drive-style Access Plan AD49: a key that newly reads
 * content is refused, also when another key reads the same path already
 * (config-source/apply-change.ts `contentDeclarationRefusal`).
 */
export function contentDeclarations(raw: Record<string, unknown>, importFiles: readonly string[] = [], legacyOpencodeDir: string | null = null): ConfigReference[] {
  const content = ({ path, folder }: ConfigReference) => isContentPath(path) || (folder && isContentPath(`${path}/skill/SKILL.md`));
  return manifestReferences(raw, importFiles, legacyOpencodeDir)
    .filter(content)
    .sort((a, b) => (a.key === b.key ? a.path.localeCompare(b.path) : a.key < b.key ? -1 : 1));
}

/**
 * The files and folders of {@link walkManifest} in the sections it
 * classifies (`CLASSIFIED_SECTIONS`): what a merged manifest document names
 * (`raw`, imports resolved), plus the imported files themselves
 * (`importFiles`). Each value as {@link referencePath} reads it, the rule
 * config paths had before the AD49 walk (`memory//x` names nothing here).
 */
export function configReferences(raw: Record<string, unknown>, importFiles: readonly string[] = []): { files: Set<string>; folders: Set<string> } {
  const files = new Set<string>();
  const folders = new Set<string>();
  walkManifest(raw, importFiles, null, (key, value, folder) => {
    if (!CLASSIFIED_SECTIONS.has(key.split('.')[0]!)) return;
    const path = referencePath(value);
    if (path) (folder ? folders : files).add(path);
  });
  return { files, folders };
}
