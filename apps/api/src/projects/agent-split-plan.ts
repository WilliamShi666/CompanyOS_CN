/**
 * The split that turning `path_access` on runs first (Drive-style Access
 * Plan A1.2), as a pure function: the config files in, the version to save
 * out. `agent-split.ts` reads the files from the config volume head and
 * saves the version.
 *
 * What the version holds:
 * - every agent declared anywhere (the root manifest or a file it imports)
 *   in `agents/<name>.yaml` beside the root, holding only
 *   `agents: { <name>: <block> }`. An agent alone in `agents/<name>.yml`
 *   keeps that file;
 * - a `prompt_file` (a `.md` file that exists) read and written inline as
 *   `prompt`: its body, without frontmatter, as the compile reads it. Two
 *   agents that name one file get one copy each. The file is removed in the
 *   same version unless the manifest still names it after the split, it is
 *   a root instruction file, or it is under `skills/`
 *   (`promptFileStillNeeded`). A prompt file that does not exist, or holds no prompt, stays
 *   `prompt_file` (the agent compiles off before and after);
 * - the root's `imports` with the entry `agents/` (added once). An imported
 *   file left with no key is removed, with the root's entry that named only
 *   it. Every key that is not an agent stays in its file; the root keeps its
 *   comments (`rewriteManifestText`).
 *
 * The plan refuses, and nothing is saved (`AgentSplitRefusal`):
 * - 409 `agent_split_no_manifest`: the version has no manifest;
 * - 409 `agent_split_legacy_manifest`: `kortix.toml` or `kortix_version` 1 or 2
 *   (any write converts it first);
 * - 409 `agent_split_manifest_invalid`: the manifest or an import does not read;
 * - 409 `agent_name_not_file_stem`: an agent name the manifest's name rule
 *   (`SLUG_RE`) refuses, so no file name is invented for it;
 * - 409 `agent_split_path_taken`: the agent folder holds a YAML file the
 *   manifest does not import. The split would overwrite it, or the new
 *   `agents/` import would take it in;
 * - 413 `agent_split_too_large`: the manifest and its imports would hold more
 *   than `YAML_TEXT_MAX_CHARS` characters with the prompts inline;
 * - 422 `agent_split_invalid`: the tree after the split does not read
 *   (a stray YAML file under `agents/` that the new import takes in);
 * - 409 `agent_split_access_unexpressible`: an access row of a declared agent
 *   cannot be written into its YAML (`agent-split-access.ts`, M5); the
 *   answer lists each `{ agent, connector, account, reason }`;
 * - 500 `agent_split_changes_rules`: with the access rows in the YAML, what an
 *   agent may do on a connector would change (`effectiveAccess`);
 * - 500 `agent_split_changes_agents`: the compiled config of an agent would
 *   change. The compile (`compileAgentConfig`, the config release compile)
 *   runs on both trees; they must match. Two parts may differ and still
 *   match: the order of agents (a folder import merges them in path order)
 *   and the `line`/`column` of a manifest error (the merged read of an
 *   imported manifest has none). `etagUnchanged` says whether the compiled
 *   JSON, and so `agentConfigEtag`, stays byte for byte.
 * With `access` (the switch passes it), the project's access rows move into
 * the agents' blocks in the same version (`moveAccessIntoAgents`).
 * A tree already in this layout, whose YAML already says what the rows say,
 * plans `unchanged`: no version.
 */
import {
  ManifestImportError,
  YAML_TEXT_MAX_CHARS,
  frontmatterBody,
  hasManifestImports,
  isTable,
  legacyFormatOf,
  parseManifestText,
  resolveManifestImportsSync,
  safeAgentFile,
  usableManifest,
  validateManifest,
  type ManifestImportReaderSync,
  type ResolvedManifest,
} from '@kortix/manifest-schema';
import { changedAccess, effectiveAccess, moveAccessIntoAgents, type AccessMove, type SplitAccessInput } from './agent-split-access';
import { agentFilePath, agentFilesFolder, isAgentFileStem, placeAgents, promptFileStillNeeded, renderManifestFile, sameData, withFolderImport, type AgentFileWrite } from './agent-files';
import { configReferences, referencePath } from './config-source/config-paths';
import { compileAgentConfig } from './lib/compile-agent-config';

/** The message of the version the split saves. */
export const AGENT_SPLIT_MESSAGE = 'Move each agent into its own file';

export type AgentSplitCode =
  | 'agent_split_no_manifest'
  | 'agent_split_legacy_manifest'
  | 'agent_split_manifest_invalid'
  | 'agent_name_not_file_stem'
  | 'agent_split_path_taken'
  | 'agent_split_too_large'
  | 'agent_split_invalid'
  | 'agent_split_access_unexpressible'
  | 'agent_split_changes_rules'
  | 'agent_split_changes_agents';

export interface AgentSplitRefusal {
  status: 'refused';
  httpStatus: 409 | 413 | 422 | 500;
  code: AgentSplitCode;
  error: string;
  detail?: Record<string, unknown>;
}

export interface AgentSplitInput {
  /** The root manifest path (`kortix.yaml`, or the project's `manifest_path`). */
  rootPath: string;
  /**
   * Repository-relative path → text of every file the split reads: the root,
   * each file its imports name (every YAML file under an imported folder),
   * and every YAML file under the agent folder. A path not here does not exist.
   */
  files: ReadonlyMap<string, string>;
  /** `prompt_file` as an agent names it → the file's text, for each one that exists. */
  prompts: ReadonlyMap<string, string>;
  /** The project's access rows (M5). Absent: the plan moves no access. */
  access?: SplitAccessInput;
}

/** What the access move did: rows now in YAML, rows of undeclared agents, and the own sets that went inline. */
export type AgentSplitAccessSummary = Pick<AccessMove, 'moved' | 'skipped' | 'inlined'>;

export type AgentSplitPlan =
  | { status: 'unchanged'; agents: number; access?: AgentSplitAccessSummary }
  | {
      status: 'split';
      files: AgentFileWrite[];
      removes: string[];
      /** Every agent, now each in its file. */
      agents: string[];
      /** The agents whose `prompt_file` went inline. */
      inlined: string[];
      /** Prompt files that went inline and stay (still named, or an instruction file). */
      keptPromptFiles: string[];
      /** The compiled config is the same JSON before and after: `agentConfigEtag` does not change. */
      etagUnchanged: boolean;
      access?: AgentSplitAccessSummary;
    }
  | AgentSplitRefusal;

function refused(httpStatus: AgentSplitRefusal['httpStatus'], code: AgentSplitCode, error: string, detail?: Record<string, unknown>): AgentSplitRefusal {
  return { status: 'refused', httpStatus, code, error, ...(detail ? { detail } : {}) };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The import reader over `files`: a path lists itself, or every file under it. */
function treeReader(files: ReadonlyMap<string, string>): ManifestImportReaderSync {
  return {
    list: (path) => [...files.keys()].filter((p) => p === path || p.startsWith(`${path}/`)).map((p) => ({ path: p })),
    read: (path) => {
      const text = files.get(path);
      if (text === undefined) throw new ManifestImportError(`${path} is not in the config`);
      return text;
    },
  };
}

/** The root at `rootPath` with its imports resolved over `files`. Throws a syntax or import error. */
function resolveTree(rootPath: string, rootText: string, files: ReadonlyMap<string, string>): ResolvedManifest {
  return resolveManifestImportsSync({ path: rootPath, raw: parseManifestText(rootText), text: rootText }, treeReader(files));
}

/** The manifest as read, with its agent names; a refusal when it does not read. */
function readBefore(input: AgentSplitInput): { resolved: ResolvedManifest; names: string[] } | AgentSplitRefusal {
  const text = input.files.get(input.rootPath);
  if (text === undefined) return refused(409, 'agent_split_no_manifest', `The config has no ${input.rootPath}: there is no agent to move.`);
  const legacy = `${input.rootPath} is in a legacy format. Save any change to the config first: Kortix then writes the current format. Then turn path_access on again.`;
  if (/\.toml$/i.test(input.rootPath)) return refused(409, 'agent_split_legacy_manifest', legacy);
  let resolved: ResolvedManifest;
  try {
    resolved = resolveTree(input.rootPath, text, input.files);
  } catch (err) {
    return refused(409, 'agent_split_manifest_invalid', `${input.rootPath} does not read: ${message(err)}. Fix it, then turn path_access on again.`);
  }
  if (legacyFormatOf(resolved.files[0]!.raw)) return refused(409, 'agent_split_legacy_manifest', legacy);
  const agents = resolved.raw.agents;
  if (agents !== undefined && agents !== null && !isTable(agents)) {
    return refused(409, 'agent_split_manifest_invalid', `\`agents\` in ${input.rootPath} is not a map of agent name to agent. Fix it, then turn path_access on again.`);
  }
  return { resolved, names: isTable(agents) ? Object.keys(agents) : [] };
}

/** Each agent block with its existing `.md` `prompt_file` written inline as `prompt`, in the key's place. */
function inlinePrompts(agents: Record<string, unknown>, prompts: ReadonlyMap<string, string>): { agents: Record<string, unknown>; inlined: string[]; files: string[] } {
  const out: Record<string, unknown> = {};
  const inlined: string[] = [];
  const files: string[] = [];
  for (const [name, block] of Object.entries(agents)) {
    const file = isTable(block) ? block.prompt_file : undefined;
    const text = typeof file === 'string' && safeAgentFile(file) ? prompts.get(file) : undefined;
    // An inline `prompt` wins over `prompt_file` in the compile: such a block stays as it is. An empty prompt file
    // stays named too, as a missing one does: inline, an empty prompt compiles otherwise.
    if (!isTable(block) || block.prompt !== undefined || text === undefined || frontmatterBody(text).trim() === '') {
      out[name] = block;
      continue;
    }
    out[name] = Object.fromEntries(Object.entries(block).map(([key, value]) => (key === 'prompt_file' ? ['prompt', frontmatterBody(text)] : [key, value])));
    inlined.push(name);
    files.push(file as string);
  }
  return { agents: out, inlined, files };
}

/** The root content: `kortix_version` is never written, as every manifest writer drops it. */
function renderRoot(raw: Record<string, unknown>, text: string): string {
  const { kortix_version: _obsolete, ...out } = raw;
  return renderManifestFile(out, text);
}

/** What one split decided, before its checks. */
interface Drafted {
  before: ResolvedManifest;
  names: string[];
  targets: ReadonlyMap<string, string>;
  written: AgentFileWrite[];
  removes: string[];
  inlined: string[];
  promptFiles: string[];
  access: AgentSplitAccessSummary | undefined;
}

/** Plan the split of `input`; see the header. */
export function planAgentSplit(input: AgentSplitInput): AgentSplitPlan {
  const read = readBefore(input);
  if ('status' in read) return read;
  const { resolved, names } = read;
  if (names.length === 0) return { status: 'unchanged', agents: 0 };
  const bad = names.filter((name) => !isAgentFileStem(name));
  if (bad.length > 0) {
    return refused(409, 'agent_name_not_file_stem', `${bad.length} agent name(s) cannot be a file name (lowercase letters, digits, "-" and "_" only): ${bad.slice(0, 5).join(', ')}. Rename them, then turn path_access on again.`, {
      agents: bad.slice(0, 50),
    });
  }
  const folder = agentFilesFolder(input.rootPath);
  const imported = new Set(resolved.files.map((file) => file.path));
  const taken = [...input.files.keys()].filter((path) => path.startsWith(`${folder}/`) && /\.ya?ml$/i.test(path) && !imported.has(path));
  if (taken.length > 0) {
    return refused(409, 'agent_split_path_taken', `${folder}/ holds ${taken.length} YAML file(s) ${input.rootPath} does not import: ${taken.slice(0, 5).join(', ')}. Move or import them, then turn path_access on again.`, {
      paths: taken.slice(0, 50),
    });
  }
  const prompted = inlinePrompts(resolved.raw.agents as Record<string, unknown>, input.prompts);
  const { inlined, files: promptFiles } = prompted;
  const moved = input.access ? moveAccessIntoAgents(prompted.agents, resolved.raw.connectors, input.access) : null;
  if (moved && !moved.ok) {
    const rows = moved.refusals.slice(0, 50);
    const named = rows.slice(0, 5).map((row) => `${row.agent} on ${row.connector} (${row.reason})`).join(', ');
    const reasons: Record<string, number> = {};
    for (const row of moved.refusals) reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
    return refused(409, 'agent_split_access_unexpressible', `${moved.refusals.length} access row(s) cannot be written into the agents' files: ${named}. Fix them with path_access off (give the agent an active account and a rule set its connector declares), then turn path_access on again.`, {
      rows,
      reasons,
    });
  }
  const agents = moved ? moved.move.agents : prompted.agents;
  const access: AgentSplitAccessSummary | undefined = moved ? { moved: moved.move.moved, skipped: moved.move.skipped, inlined: moved.move.inlined } : undefined;
  const targets = new Map(
    names.map((name) => {
      const yml = `${folder}/${name}.yml`;
      return [name, resolved.origins.agents[name] === yml ? yml : agentFilePath(input.rootPath, name)] as const;
    }),
  );
  const rootText = input.files.get(input.rootPath)!;
  const next = withFolderImport(resolved.files[0]!.raw, { ...resolved.raw, agents, ...(moved?.move.inlined.length ? { connectors: moved.move.connectors } : {}) }, folder);
  const placement = placeAgents(resolved, next, targets);
  const written: AgentFileWrite[] = [];
  if (placement.rootChanged) written.push({ path: input.rootPath, content: renderRoot(placement.root, rootText) });
  for (const file of placement.files) {
    const content = renderManifestFile(file.raw, file.text);
    if (content !== input.files.get(file.path)) written.push({ path: file.path, content });
  }
  if (written.length === 0 && placement.removes.length === 0) {
    // Nothing to write: the YAML must already say what the rows say.
    const changes = input.access ? accessChanges(resolved.raw, resolved.raw, input.access) : null;
    return changes ?? { status: 'unchanged', agents: names.length, ...(access ? { access } : {}) };
  }
  return checkedSplit(input, { before: resolved, names, targets, written, removes: placement.removes, inlined, promptFiles, access });
}

/** The tree after the draft: read again, its prompt files decided, and its compile compared with the one before. */
function checkedSplit(input: AgentSplitInput, draft: Drafted): AgentSplitPlan {
  const after = new Map(input.files);
  for (const path of draft.removes) after.delete(path);
  for (const file of draft.written) after.set(file.path, file.content);
  const chars = importedChars(input.rootPath, draft.before, after, new Set(draft.removes));
  if (chars > YAML_TEXT_MAX_CHARS) {
    return refused(413, 'agent_split_too_large', `With every prompt inline, ${input.rootPath} and its imports would hold ${chars.toLocaleString('en-US')} characters, more than the ${YAML_TEXT_MAX_CHARS.toLocaleString('en-US')} Kortix reads. Shorten the longest prompts, then turn path_access on again.`, {
      chars,
      limit_chars: YAML_TEXT_MAX_CHARS,
    });
  }
  let resolved: ResolvedManifest;
  try {
    resolved = resolveTree(input.rootPath, after.get(input.rootPath)!, after);
  } catch (err) {
    return refused(422, 'agent_split_invalid', `After the split, ${input.rootPath} would not read: ${message(err)}. Nothing was saved.`);
  }
  const misplaced = draft.names.filter((name) => resolved.origins.agents[name] !== draft.targets.get(name));
  if (misplaced.length > 0) {
    return refused(422, 'agent_split_invalid', `After the split, ${misplaced.length} agent(s) would not be in their own file: ${misplaced.slice(0, 5).join(', ')}. Nothing was saved.`, { agents: misplaced.slice(0, 50) });
  }
  const named = configReferences(resolved.raw, resolved.files.slice(1).map((file) => file.path));
  const kept = new Set<string>();
  const promptRemoves = new Set<string>();
  for (const value of draft.promptFiles) {
    const path = referencePath(value);
    if (!path) continue;
    if (promptFileStillNeeded(path, named)) kept.add(path);
    else promptRemoves.add(path);
  }
  const beforeSet = compiledAgentSet(hasManifestImports(draft.before.files[0]!.raw) ? draft.before.raw : input.files.get(input.rootPath)!, input.prompts);
  const afterSet = compiledAgentSet(resolved.raw, input.prompts);
  const changed = changedParts(beforeSet, afterSet);
  if (changed.agents.length > 0 || changed.keys.length > 0) {
    return refused(500, 'agent_split_changes_agents', `The split would change the compiled config (${[...changed.agents.map((a) => `agent ${a}`), ...changed.keys].slice(0, 5).join(', ')}). Nothing was saved.`, changed);
  }
  const changes = input.access ? accessChanges(draft.before.raw, resolved.raw, input.access) : null;
  if (changes) return changes;
  return {
    status: 'split',
    files: draft.written,
    removes: [...draft.removes, ...promptRemoves],
    agents: draft.names,
    inlined: draft.inlined,
    keptPromptFiles: [...kept],
    etagUnchanged: beforeSet === afterSet,
    ...(draft.access ? { access: draft.access } : {}),
  };
}

/**
 * 500 `agent_split_changes_rules` when what an agent may do on a connector
 * differs: before, the YAML and the rows as the runtime reads them; after,
 * the YAML alone, as the access sync writes the rows from it. Null when equal.
 */
function accessChanges(beforeRaw: Record<string, unknown>, afterRaw: Record<string, unknown>, access: SplitAccessInput): AgentSplitRefusal | null {
  const pairs = changedAccess(effectiveAccess(beforeRaw, access.rows), effectiveAccess(afterRaw, null));
  if (pairs.length === 0) return null;
  return refused(500, 'agent_split_changes_rules', `Moving the access rows into the agents' files would change what ${pairs.length} agent(s) may do on a connector (${pairs.slice(0, 5).map((p) => `${p.agent} on ${p.connector}`).join(', ')}). Nothing was saved.`, {
    pairs: pairs.slice(0, 50),
  });
}

/** The characters of the root and every YAML file it imports after the split: the files it imported before that stay, and every YAML file under the agent folder. */
function importedChars(rootPath: string, before: ResolvedManifest, after: ReadonlyMap<string, string>, removed: ReadonlySet<string>): number {
  const folder = `${agentFilesFolder(rootPath)}/`;
  const paths = new Set(before.files.slice(1).map((file) => file.path).filter((path) => !removed.has(path)));
  for (const path of after.keys()) if (path.startsWith(folder) && /\.ya?ml$/i.test(path)) paths.add(path);
  let chars = after.get(rootPath)?.length ?? 0;
  for (const path of paths) chars += after.get(path)?.length ?? 0;
  return chars;
}

/** The compiled agent set of a manifest (its text, or a merged document), as the release compile builds it (`applyManifest`, compile-agent-config.ts). */
function compiledAgentSet(source: string | Record<string, unknown>, prompts: ReadonlyMap<string, string>): string {
  const { parsed, issues } = validateManifest(source);
  return JSON.stringify(compileAgentConfig(usableManifest(parsed, issues), Object.fromEntries(prompts), [...issues]));
}

/**
 * The parts of two compiled sets that differ, compared without the two
 * differences a split may make: the order of agents (and so of each
 * command's runner list) and the `line`/`column` of manifest issues.
 */
function changedParts(beforeSet: string, afterSet: string): { agents: string[]; keys: string[] } {
  if (beforeSet === afterSet) return { agents: [], keys: [] };
  const canonical = (json: string) => {
    const set = JSON.parse(json) as Record<string, unknown>;
    if (isTable(set.commands)) {
      for (const command of Object.values(set.commands)) if (isTable(command) && Array.isArray(command.agents)) command.agents = [...command.agents].sort();
    }
    if (Array.isArray(set.manifest_issues)) {
      set.manifest_issues = set.manifest_issues
        .map((issue) => {
          const { line: _line, column: _column, ...rest } = issue as Record<string, unknown>;
          return JSON.stringify(rest);
        })
        .sort();
    }
    return set;
  };
  const a = canonical(beforeSet);
  const b = canonical(afterSet);
  const agentsA = isTable(a.agent) ? a.agent : {};
  const agentsB = isTable(b.agent) ? b.agent : {};
  const agents = [...new Set([...Object.keys(agentsA), ...Object.keys(agentsB)])].filter((name) => !sameData(agentsA[name], agentsB[name]));
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => key !== 'agent' && !sameData(a[key], b[key]));
  return { agents, keys };
}
