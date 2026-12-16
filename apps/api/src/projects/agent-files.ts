/**
 * One file per agent (Drive-style Access Plan A1.2 and A1.3). While the flag
 * `path_access` is on, every agent is ONE file beside the root manifest,
 * `agents/<name>.yaml`, that holds only `agents: { <name>: <block> }` with the
 * prompt inline (`prompt: |`). A share of that file then shares that agent
 * alone. The root imports the folder (`imports: [agents/]`). Skills stay
 * folders. Both layouts are valid manifests; the flag decides only where a
 * write puts an agent.
 *
 * This module is pure: files in, files out, no storage call.
 * - {@link placeAgents}: the one placement rule. Each named agent goes to its
 *   file; every other entry stays in the file that declares it
 *   (`splitManifestByOrigin`). An imported file left with no key is removed,
 *   and so is the root's import entry that named only it.
 * - {@link agentFileWrites}: what a manifest writer saves while the flag is
 *   on (`manifestWrites`, manifest-io.ts): a new agent goes to its own file,
 *   a removed agent's emptied file is removed, a rename does both.
 * - {@link promptFileStillNeeded}: whether a prompt file stays after its
 *   agent's prompt went inline.
 * The split that the switch to on runs is `agent-split-plan.ts`.
 */
import {
  AGENT_FILES_DIR,
  IMPORTABLE_LIST_KEYS,
  IMPORTABLE_MAP_KEYS,
  SLUG_RE,
  isTable,
  normalizeImportPath,
  parseManifestText,
  rewriteManifestText,
  serializeManifestObject,
  splitManifestByOrigin,
  type ManifestOrigins,
  type ManifestSourceFile,
  type ResolvedManifest,
} from '@kortix/manifest-schema';

/** A file a placement writes, whole. */
export interface AgentFileWrite {
  path: string;
  content: string;
}

/** The folder of agent files beside the root manifest, with no trailing slash: `agents`, or `config/agents` for `config/kortix.yaml`. */
export function agentFilesFolder(rootPath: string): string {
  return `${rootPath.slice(0, rootPath.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`;
}

/** The file of agent `name`: `<folder>/<name>.yaml`. */
export function agentFilePath(rootPath: string, name: string): string {
  return `${agentFilesFolder(rootPath)}/${name}.yaml`;
}

/**
 * Whether `name` is a safe file stem. The manifest's agent name rule
 * (`SLUG_RE`: lowercase letters, digits, `-` and `_`, at most 128
 * characters, first a letter or digit) already is one: no `/`, no `.`, no
 * case clash on a case-insensitive disk.
 */
export function isAgentFileStem(name: string): boolean {
  return SLUG_RE.test(name);
}

const ALL_KEYS = [...IMPORTABLE_LIST_KEYS, ...IMPORTABLE_MAP_KEYS];

/** Origins with every collection and no entry: every entry is the root's. */
function rootOrigins(): ManifestOrigins {
  return Object.fromEntries(ALL_KEYS.map((key) => [key, {}])) as ManifestOrigins;
}

/** Structural equality for YAML data. */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameData(item, b[i]));
  }
  if (!isTable(a) || !isTable(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

const agentNames = (raw: Record<string, unknown>): string[] => (isTable(raw.agents) ? Object.keys(raw.agents) : []);

/**
 * `next` with the import entry `<folder>/` added to the root's `imports`,
 * unless an entry names that folder already. A root with no `imports` gets
 * the key where its `agents` key is (else at the end), so the file reads
 * `default_agent`, …, `imports` in place of the agents it no longer holds.
 */
export function withFolderImport(rootRaw: Record<string, unknown>, next: Record<string, unknown>, folder: string): Record<string, unknown> {
  const current = next.imports;
  const entry = `${folder}/`;
  if (Array.isArray(current)) {
    return current.some((value) => normalizeImportPath(value) === folder) ? next : { ...next, imports: [...current, entry] };
  }
  const out: Record<string, unknown> = {};
  let placed = false;
  for (const [key, value] of Object.entries(next)) {
    if (key === 'imports') {
      out.imports = [entry];
      placed = true;
      continue;
    }
    if (key === 'agents' && !placed && Object.hasOwn(rootRaw, 'agents')) {
      out.imports = [entry];
      placed = true;
    }
    out[key] = value;
  }
  if (!placed) out.imports = [entry];
  return out;
}

/** A file of a placement: its path, what it holds after, and its text as read (absent: a new file). */
export interface PlacedFile {
  path: string;
  raw: Record<string, unknown>;
  text?: string;
}

/** What {@link placeAgents} decided: the root's content, the imported files it changed or made, and the files it removes. */
export interface AgentPlacement {
  root: Record<string, unknown>;
  rootChanged: boolean;
  files: PlacedFile[];
  removes: string[];
}

/**
 * Place the edited merged document `next` over the files of `resolved`:
 * each agent `targets` names goes to that file (a new file when the tree
 * has none there), every other entry stays in the file that declares it, and
 * a new entry `targets` does not name goes to the root. Then:
 * - an `agents` map this placement emptied is dropped from its file;
 * - an imported file it left with no key is removed;
 * - each root import entry that named only removed files is dropped (a
 *   folder entry that matches no file is an import error), and `imports`
 *   with it when no entry is left.
 * `next.imports` is the root's list as it should read before that last step.
 */
export function placeAgents(resolved: ResolvedManifest, next: Record<string, unknown>, targets: ReadonlyMap<string, string>): AgentPlacement {
  const [root] = resolved.files;
  if (!root) throw new Error('A placement needs the root manifest file');
  const files: ManifestSourceFile[] = [...resolved.files];
  const known = new Set(files.map((file) => file.path));
  const made = new Set<string>();
  const origins = { ...resolved.origins, agents: { ...resolved.origins.agents } };
  for (const [name, path] of targets) {
    origins.agents[name] = path;
    if (known.has(path)) continue;
    files.push({ path, raw: {} });
    known.add(path);
    made.add(path);
  }
  const [rootPart, ...rest] = splitManifestByOrigin({ raw: resolved.raw, files, origins }, next);
  const readAs = new Map(files.map((file) => [file.path, file]));
  const dropEmptiedAgents = (raw: Record<string, unknown>, was: Record<string, unknown>) => {
    if (isTable(raw.agents) && Object.keys(raw.agents).length === 0 && agentNames(was).length > 0) delete raw.agents;
  };
  const rootRaw = rootPart!.raw;
  dropEmptiedAgents(rootRaw, root.raw);
  const placed: PlacedFile[] = [];
  const removes: string[] = [];
  for (const part of rest) {
    const was = readAs.get(part.path)!;
    dropEmptiedAgents(part.raw, was.raw);
    if (!made.has(part.path) && Object.keys(part.raw).length === 0 && Object.keys(was.raw).length > 0) removes.push(part.path);
    else if (made.has(part.path) || !sameData(part.raw, was.raw)) placed.push({ path: part.path, raw: part.raw, ...(was.text !== undefined ? { text: was.text } : {}) });
  }
  if (removes.length > 0 && Array.isArray(rootRaw.imports)) {
    const gone = new Set(removes);
    const remaining = [...known].filter((path) => path !== root.path && !gone.has(path));
    const matches = (entry: string, path: string) => path === entry || path.startsWith(`${entry}/`);
    const kept = rootRaw.imports.filter((value) => {
      const entry = normalizeImportPath(value);
      if (entry === null) return true;
      return !removes.some((path) => matches(entry, path)) || remaining.some((path) => matches(entry, path));
    });
    // A list this placement emptied goes with its last entry.
    if (kept.length > 0) rootRaw.imports = kept;
    else delete rootRaw.imports;
  }
  return { root: rootRaw, rootChanged: !sameData(rootRaw, root.raw), files: placed, removes };
}

/** `raw` written into `text` (comments kept), or rendered whole when there is no text or the edit cannot be proven. */
export function renderManifestFile(raw: Record<string, unknown>, text: string | undefined): string {
  return (text !== undefined ? rewriteManifestText(text, raw) : null) ?? serializeManifestObject(raw);
}

/** What one manifest edit saves while the flag is on (the shape of `ManifestWrites` in manifest-io.ts). */
export interface AgentFileWrites {
  files: AgentFileWrite[];
  alsoExpect: Array<{ path: string; sha: string }>;
  deletes: string[];
}

/** The parts of a `ParsedManifest` {@link agentFileWrites} reads. */
export interface AgentFileManifest {
  /** The edited merged document. */
  raw: Record<string, unknown>;
  imports?: ResolvedManifest;
  source?: string | null;
}

/**
 * The files one manifest edit saves while `path_access` is on, or null when
 * the edit adds and removes no agent: the writer then saves as with the flag
 * off. `asRead` is the merged document before the edit; `rootContent`
 * renders the root (the writer's comment-keeping serializer).
 * - A new agent goes to `agents/<name>.yaml`; the root gets the import entry
 *   `agents/` when it has none, and changes in nothing else.
 * - A removed agent leaves its file: an imported file left with no key is
 *   removed, with the root's import entry that named only it.
 * - A rename is both: the file of the new name is written, the old one removed.
 * An agent name that is not a file stem stays in the root (the validator
 * refuses such a name anyway). The root is written when it changed, or when
 * no other file is (as with the flag off).
 */
export function agentFileWrites(
  manifest: AgentFileManifest,
  rootPath: string,
  asRead: Record<string, unknown>,
  rootContent: (raw: Record<string, unknown>) => string,
): AgentFileWrites | null {
  const before = new Set(agentNames(asRead));
  const after = agentNames(manifest.raw);
  const added = after.filter((name) => !before.has(name));
  const removed = [...before].some((name) => !after.includes(name));
  if (added.length === 0 && !removed) return null;
  const resolved: ResolvedManifest = manifest.imports ?? {
    raw: asRead,
    files: [{ path: rootPath, raw: typeof manifest.source === 'string' ? parseManifestText(manifest.source) : asRead }],
    origins: rootOrigins(),
  };
  const rootFile = resolved.files[0]!;
  const targets = new Map(added.filter(isAgentFileStem).map((name) => [name, agentFilePath(rootPath, name)] as const));
  const next = targets.size > 0 ? withFolderImport(rootFile.raw, manifest.raw, agentFilesFolder(rootPath)) : manifest.raw;
  const placement = placeAgents(resolved, next, targets);
  const files: AgentFileWrite[] = placement.files.map((file) => ({ path: file.path, content: renderManifestFile(file.raw, file.text) }));
  if (placement.rootChanged || files.length === 0) files.unshift({ path: rootPath, content: rootContent(placement.root) });
  const alsoExpect = resolved.files.slice(1).flatMap((file) => (typeof file.revision === 'string' ? [{ path: file.path, sha: file.revision }] : []));
  return { files, alsoExpect, deletes: placement.removes };
}

/** The files and folders the merged manifest names (`configReferences` in config-source/config-paths.ts). */
export interface NamedPaths {
  files: ReadonlySet<string>;
  folders: Iterable<string>;
}

/** The root files every session reads as project instructions (`ROOT_FILES` in config-paths.ts). */
const INSTRUCTION_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/**
 * Whether the prompt file at `path` (repository-relative) stays after the
 * prompt of every agent that named it went inline: when the merged manifest
 * after the change still names it (another agent's or a command's
 * `prompt_file`, a tool module, a file under a skill folder it names), when
 * it is a root instruction file (`AGENTS.md`, `CLAUDE.md`), or when it is
 * under `skills/`. Any other prompt file is removed in the same version.
 */
export function promptFileStillNeeded(path: string, named: NamedPaths): boolean {
  if (INSTRUCTION_FILES.has(path) || path === 'skills' || path.startsWith('skills/') || named.files.has(path)) return true;
  for (const folder of named.folders) if (path.startsWith(`${folder}/`)) return true;
  return false;
}
