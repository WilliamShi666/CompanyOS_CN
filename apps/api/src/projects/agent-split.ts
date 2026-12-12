/**
 * The split that turning `path_access` on runs first (Drive-style Access
 * Plan A1.2; feature-flags/write.ts `writeProjectFeatureFlag`): every agent
 * moves into its own file `agents/<name>.yaml` with its prompt inline, in ONE
 * config volume version, before the flag is written. What the version holds
 * and when it refuses: `agent-split-plan.ts`.
 *
 * Read: the volume head (`servedConfigVolumeHead`), the manifest and its
 * imports at that version, every YAML file under the agent folder, and each
 * prompt file an agent names. Saved: through the one write path
 * (`saveConfigChange` → `applyConfigChange`: every check, the compile
 * validation included) as Kortix itself (`systemConfigWriter`), with the
 * message {@link AGENT_SPLIT_MESSAGE}, based on the head it read. A head that
 * moved meanwhile reads and plans once more, then refuses.
 *
 * Before it plans, every YAML file of the agent folder at the head must
 * declare exactly the agent of its name (`agentFileDeclarationIssue`,
 * iam/path-access.ts): with the flag on, the level of an agent file is keyed
 * on its name. A file that declares no agent, another agent or several
 * refuses the switch with 409 `agent_file_invalid`, naming each file (read
 * from the head the split already reads, no other query). The operator fixes
 * them with the flag off, then turns it on again.
 *
 * The project's access rows (`agent_connector_access`) move into the agents'
 * blocks in the same version (owner decision M5, `agent-split-access.ts`;
 * read by `loadSplitAccess`). When an agent's own set went inline, its rows
 * then name `@<agent>` (`retireMovedOwnSets`). The result carries the hash of
 * the rows: the flag write compares it in its transaction
 * ({@link refuseMovedAgentAccess}).
 *
 * A refusal throws {@link AgentSplitRefusedError}: nothing is saved, and the
 * flag is not written. The routes answer it with {@link agentSplitHttpAnswer}.
 * A tree already in the layout saves nothing. Turning the flag off moves
 * nothing back: both layouts are valid manifests.
 */
import { ManifestImportError, ManifestSyntaxError, isTable, parseManifestText, safeAgentFile } from '@kortix/manifest-schema';
import { agentFileDeclarationIssue, treePath } from '../iam/path-access';
import { logger } from '../lib/logger';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { AGENT_SPLIT_MESSAGE, planAgentSplit, type AgentSplitAccessSummary, type AgentSplitCode } from './agent-split-plan';
import { agentAccessHash, loadSplitAccess, retireMovedOwnSets } from './agent-split-access-rows';
import type { AccessRefusalReason } from './agent-split-access';
import { agentFilesFolder } from './agent-files';
import { configReaderAt, type ConfigRefReader } from './config-source';
import { isRepoFileNotFoundError } from './git/files';
import { saveConfigChange, systemConfigWriter } from './lib/config-save';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import type { ProjectRow } from './lib/serializers';
import { ManifestWriteRefusedError } from './manifest-io';

export { AGENT_SPLIT_MESSAGE } from './agent-split-plan';

/** Reads of one split at once: each is a query and a storage call. */
const SPLIT_READS = 8;
/** The most plans of one switch: the head moved under the first save, so it reads again once. */
const SPLIT_ATTEMPTS = 2;

/** A split that did not save: the switch of `path_access` answers `status` with `{ error, code, …detail }`, and the flag stays as it was. */
export class AgentSplitRefusedError extends Error {
  constructor(
    readonly code: AgentSplitCode | 'agent_split_no_volume_head' | 'agent_split_head_moved' | (string & {}),
    readonly status: 409 | 413 | 422 | 500 | 503 | 400 | 403,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AgentSplitRefusedError';
  }
}

/** The answer of the two `features` routes for an error the split threw; null for any other error (the caller rethrows it). */
export function agentSplitHttpAnswer(err: unknown): { status: AgentSplitRefusedError['status']; body: Record<string, unknown> } | null {
  if (!(err instanceof AgentSplitRefusedError)) return null;
  return { status: err.status, body: { error: err.message, code: err.code, ...err.detail } };
}

/** What the access move did, and the hash of the rows the flag write must still find. */
export interface AgentSplitAccessResult {
  moved: number;
  /** Rows of agents the manifest does not declare: the first access sync deletes them. */
  skipped: number;
  inlined: number;
  hash: string;
}

/** What a split did: the version it saved, or `unchanged` when the tree already had the layout. */
export type AgentSplitResult =
  | { status: 'split'; versionId: string; agents: number; etagUnchanged: boolean; access: AgentSplitAccessResult }
  | { status: 'unchanged'; agents: number; access: AgentSplitAccessResult };

/** 409 `agent_split_access_moved`: an access row was written while the switch moved them. */
function accessMovedError(): AgentSplitRefusedError {
  return new AgentSplitRefusedError(
    'agent_split_access_moved',
    409,
    "An agent's connector access changed while the switch moved it into the agents' files. path_access is still off. Turn it on again.",
  );
}

/**
 * The race guard of the flag write: throws 409 `agent_split_access_moved`
 * when the access rows of `projectId` no longer hash to `expected` (the
 * split's result). `executor` is the flag write's transaction.
 */
export async function refuseMovedAgentAccess(projectId: string, expected: string, executor?: Parameters<typeof agentAccessHash>[1]): Promise<void> {
  if ((await agentAccessHash(projectId, executor)) !== expected) throw accessMovedError();
}

const accessResult = (summary: AgentSplitAccessSummary | undefined, hash: string): AgentSplitAccessResult => ({
  moved: summary?.moved ?? 0,
  skipped: summary?.skipped ?? 0,
  inlined: summary?.inlined.length ?? 0,
  hash,
});

/**
 * Move every agent of `project` into its own file. `project` is the row as it
 * reads after the flag write (its `metadata`): the switch that turns
 * `config_volume` on in the same breath serves the volume only then.
 */
export async function splitAgentsForPathAccess(project: ProjectRow): Promise<AgentSplitResult> {
  for (let attempt = 1; ; attempt++) {
    const head = await servedConfigVolumeHead(project);
    if (!head) {
      throw new AgentSplitRefusedError(
        'agent_split_no_volume_head',
        409,
        'The config volume of this workspace holds no version yet, so there is no agent to move. Import the config first (turn config_volume on, or run the config import), then turn path_access on.',
      );
    }
    const reader = await configReaderAt(project, head, { gitAuth: 'none' });
    const input = { ...(await readSplitInput(reader)), access: await loadSplitAccess(project.projectId) };
    refuseMisfiledAgents(input);
    const plan = planAgentSplit(input);
    if (plan.status === 'refused') throw new AgentSplitRefusedError(plan.code, plan.httpStatus, plan.error, plan.detail);
    if (plan.status === 'unchanged') return { status: 'unchanged', agents: plan.agents, access: accessResult(plan.access, input.access.hash) };
    const saved = await save(project, head, input.rootPath, plan.files, plan.removes);
    if (saved.ok) {
      let hash = input.access.hash;
      if (plan.access?.inlined.length) {
        const retired = await retireMovedOwnSets(project.projectId, hash, plan.access.inlined);
        if (retired.moved) throw accessMovedError();
        hash = retired.hash;
      }
      const access = accessResult(plan.access, hash);
      logger.info(
        `[agent-split] project ${project.projectId}: moved ${plan.agents.length} agent(s) into their own files (${plan.inlined.length} prompt(s) inline, ${plan.removes.length} file(s) removed) in ${saved.versionId}; ${access.moved} access row(s) and ${access.inlined} own rule set(s) into the files; compiled config ${plan.etagUnchanged ? 'byte for byte the same' : 'the same but for agent order'}`,
      );
      return { status: 'split', versionId: saved.versionId, agents: plan.agents.length, etagUnchanged: plan.etagUnchanged, access };
    }
    if (attempt >= SPLIT_ATTEMPTS) {
      throw new AgentSplitRefusedError('agent_split_head_moved', 409, 'The config changed while its agents were moved into their own files. Nothing was saved. Turn path_access on again.');
    }
  }
}

/** What the switch would do with a project's access rows (M5), in counts only: no name, label or id. */
export interface AccessMoveDryRun {
  rows: number;
  /** Rows of declared agents the version would hold. */
  moved: number;
  /** Rows of agents the config does not declare: the first access sync deletes them. */
  skipped: number;
  /** Own rule sets that would move inline. */
  inlined: number;
  /** The switch's refusal code; null when it would pass. */
  refused: string | null;
  /** With `agent_split_access_unexpressible`: the refused rows by reason. */
  reasons: Partial<Record<AccessRefusalReason, number>>;
}

/**
 * The dry run of the access move for `project` (operator script
 * scripts/path-access-seed.ts `--access-move`): the switch's read and plan,
 * no save and no write. Null when the config volume serves no head.
 */
export async function planAccessMoveDryRun(project: ProjectRow): Promise<AccessMoveDryRun | null> {
  const head = await servedConfigVolumeHead(project);
  if (!head) return null;
  const access = await loadSplitAccess(project.projectId);
  const out: AccessMoveDryRun = { rows: access.rows.length, moved: 0, skipped: 0, inlined: 0, refused: null, reasons: {} };
  try {
    const input = { ...(await readSplitInput(await configReaderAt(project, head, { gitAuth: 'none' }))), access };
    refuseMisfiledAgents(input);
    const plan = planAgentSplit(input);
    if (plan.status === 'refused') {
      out.refused = plan.code;
      return { ...out, reasons: (plan.detail?.reasons as AccessMoveDryRun['reasons'] | undefined) ?? {} };
    }
    return { ...out, moved: plan.access?.moved ?? 0, skipped: plan.access?.skipped ?? 0, inlined: plan.access?.inlined.length ?? 0 };
  } catch (err) {
    if (err instanceof AgentSplitRefusedError) return { ...out, refused: err.code };
    throw err;
  }
}

/** Throws 409 `agent_file_invalid` when a YAML file of the agent folder does not declare exactly the agent of its name. */
function refuseMisfiledAgents(input: Parameters<typeof planAgentSplit>[0]): void {
  const folder = `${agentFilesFolder(input.rootPath)}/`;
  const issues: Array<{ path: string; issue: string }> = [];
  for (const [path, text] of input.files) {
    if (!path.startsWith(folder)) continue;
    const issue = agentFileDeclarationIssue(treePath(path, input.rootPath), text);
    if (issue) issues.push({ path, issue });
  }
  if (issues.length === 0) return;
  issues.sort((a, b) => a.path.localeCompare(b.path));
  const named = issues.slice(0, 5).map(({ path }) => path).join(', ');
  throw new AgentSplitRefusedError(
    'agent_file_invalid',
    409,
    `${issues.length} agent file(s) do not declare exactly the agent of their name: ${named}. With path_access on, an agent file declares one agent, keyed by its file name. Nothing was changed. Fix them with path_access off, then turn path_access on again.`,
    { paths: issues.slice(0, 50).map(({ path }) => path), issues: issues.slice(0, 50).map(({ issue }) => issue) },
  );
}

/** The root, its imports, the agent folder's YAML files and each named prompt file, at the reader's version. */
async function readSplitInput(reader: ConfigRefReader): Promise<Parameters<typeof planAgentSplit>[0]> {
  let found;
  try {
    found = await reader.readManifestFile({ strictRef: true });
  } catch (err) {
    if (err instanceof ManifestImportError || err instanceof ManifestSyntaxError) {
      throw new AgentSplitRefusedError('agent_split_manifest_invalid', 409, `The manifest does not read: ${err.message}. Fix it, then turn path_access on again.`);
    }
    throw err;
  }
  if (!found) return { rootPath: 'kortix.yaml', files: new Map(), prompts: new Map() };
  const files = new Map<string, string>([[found.path, found.rootContent]]);
  for (const file of found.imports?.files.slice(1) ?? []) files.set(file.path, file.text ?? (await reader.readFile(file.path)));
  const folder = agentFilesFolder(found.path);
  const stray = (await reader.listFiles(folder)).map((entry) => entry.path).filter((path) => /\.ya?ml$/i.test(path) && !files.has(path));
  const strayTexts = await mapWithConcurrency(stray, SPLIT_READS, (path) => reader.readFile(path));
  stray.forEach((path, i) => files.set(path, strayTexts[i]!));
  const merged = found.imports?.raw ?? parsedOrEmpty(found.content);
  const named = new Set<string>();
  for (const block of Object.values(isTable(merged.agents) ? merged.agents : {})) {
    const file = isTable(block) ? safeAgentFile(block.prompt_file) : null;
    if (file) named.add(file);
  }
  const prompts = new Map<string, string>();
  await mapWithConcurrency([...named], SPLIT_READS, async (path) => {
    try {
      prompts.set(path, await reader.readFile(path));
    } catch (err) {
      if (!isRepoFileNotFoundError(err)) throw err;
    }
  });
  return { rootPath: found.path, files, prompts };
}

/** A root with no imports, parsed; empty when it does not parse (the plan reads the text again and refuses it). */
function parsedOrEmpty(text: string): Record<string, unknown> {
  try {
    return parseManifestText(text);
  } catch {
    return {};
  }
}

/** Save the planned version on `head`: the new version, or `ok: false` when the head moved; any other refusal throws. */
async function save(project: ProjectRow, head: string, rootPath: string, files: Array<{ path: string; content: string }>, removes: string[]): Promise<{ ok: true; versionId: string } | { ok: false }> {
  let result;
  try {
    result = await saveConfigChange(systemConfigWriter(project.accountId), project, { files, removes, base: head, message: AGENT_SPLIT_MESSAGE }, rootPath);
  } catch (err) {
    if (err instanceof ManifestWriteRefusedError) {
      throw new AgentSplitRefusedError('agent_split_invalid', 422, `After the split the manifest would not validate: ${err.message}. Nothing was saved.`, { issues: err.issues.slice(0, 50) });
    }
    throw err;
  }
  if (result.ok) return { ok: true, versionId: result.version.id };
  if (result.conflict) return { ok: false };
  throw new AgentSplitRefusedError(result.code ?? 'agent_split_save_refused', result.status === 202 ? 409 : result.status, result.error, result.body);
}
