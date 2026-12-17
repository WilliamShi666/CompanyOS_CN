/**
 * The first config volume version of a workspace created with no repository
 * (Config Volume Plan P7.4): the starter's config files, saved by Kortix.
 *
 * `provision-core.ts` creates such a workspace on a server with no managed git
 * backend while config volumes serve new workspaces. The starter's files that
 * are no config path (`README.md`, `.gitignore`, `memory/`) stay out, as a git
 * import leaves them out: the volume holds config only.
 *
 * A workspace created with Drive-style access (`path_access`, folded into the
 * config volume, A8.5) gets its starter already split: every agent in its own
 * file `agents/<name>.yaml`, prompt inline (the plan the switch runs,
 * agent-split-plan.ts). So its first version is the only one, and no save
 * removes a file, which a Platinum without the removes count refuses.
 */
import { RESOURCE_COLLECTIONS, RESOURCE_FILE_FOLDERS, parseManifestText } from '@kortix/manifest-schema';
import type { StarterTemplateId } from '@kortix/starter';
import { configReferences, isConfigPath } from '../config-source/config-paths';
import { agentFilesFolder } from '../agent-files';
import { planAgentSplit } from '../agent-split-plan';
import { buildProjectSeedFiles, defaultAgentFromSeedFiles } from '../seed-files';
import { ensureConfigVolume, saveConfigVersion } from './index';
import { recordVersionPaths } from './paths';

/** The author of a starter version. */
export const CONFIG_STARTER_AUTHOR = { kind: 'system', id: 'starter', label: 'Kortix' } as const;

/** The message of a starter version. */
export function starterVersionMessage(template: StarterTemplateId): string {
  return `Create the workspace from the ${template} starter`;
}

/**
 * Create the workspace's config volume and save the starter's config files as
 * its first version, recorded in the path index with its author and message
 * (Platinum stores neither). Answers the version and the starter manifest's
 * `default_agent`. Throws when Platinum or the save fails: the caller removes
 * the workspace row, and the row's removal queues the volume's deletion.
 *
 * The save names no `base`. This request made the volume, so it holds no
 * version a base would protect. A Platinum that does not echo `base_id`
 * (production until Platinum PR #4027 ships) refuses every save with a base
 * (`ConfigBaseUnsupportedError`). With no base, a second writer merges
 * instead of failing the create.
 *
 * `splitAgents`: the workspace starts with Drive-style access, so each agent
 * goes into its own file before the save ({@link splitStarterAgents}).
 */
export async function saveStarterConfigVersion(input: {
  projectId: string;
  projectName: string;
  repoFullName: string;
  template: StarterTemplateId;
  manifestPath: string;
  splitAgents?: boolean;
}): Promise<{ versionId: string; defaultAgent: string | null }> {
  const built = await buildProjectSeedFiles({ projectName: input.projectName, repoFullName: input.repoFullName, template: input.template });
  const seed = input.splitAgents ? { ...built, files: splitStarterAgents(built.files, input.manifestPath) } : built;
  const manifest = seed.files.find((f) => f.path === input.manifestPath);
  const references = configReferences(manifest ? parseManifestText(manifest.content) : {});
  const rules = { manifestPath: input.manifestPath, references: { files: references.files, folders: [...references.folders] } };
  const files = seed.files.filter((f) => isConfigPath(f.path, rules));
  const message = starterVersionMessage(input.template);

  const cv = await ensureConfigVolume(input.projectId);
  const saved = await saveConfigVersion(cv, { files, removes: [], author: CONFIG_STARTER_AUTHOR, message });
  // A save with no base never answers head_moved; this narrows the type.
  if (saved.status !== 'applied') throw new Error(`The starter save of project ${input.projectId} answered ${saved.status}`);
  await recordVersionPaths(input.projectId, saved.version.id, files.map((f) => f.path), CONFIG_STARTER_AUTHOR, message, new Date(saved.version.created_at));
  return { versionId: saved.version.id, defaultAgent: defaultAgentFromSeedFiles(files, input.manifestPath) };
}

/**
 * The starter's files with every agent moved into its own file, as the
 * Drive-style access switch moves them (agent-split-plan.ts `planAgentSplit`,
 * with no access rows: a new workspace has none). A starter the plan refuses
 * throws: the caller removes the workspace (a template test keeps every
 * starter splittable).
 */
export function splitStarterAgents<F extends { path: string; content: string }>(files: F[], manifestPath: string): Array<F | { path: string; content: string }> {
  // The agent folder and every one-file folder (AD91): the plan reads each YAML file there.
  const dir = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1);
  const folders = [`${agentFilesFolder(manifestPath)}/`, ...RESOURCE_COLLECTIONS.map((key) => `${dir}${RESOURCE_FILE_FOLDERS[key]}/`)];
  const yaml = files.filter((f) => f.path === manifestPath || (folders.some((folder) => f.path.startsWith(folder)) && /\.ya?ml$/i.test(f.path)));
  const plan = planAgentSplit({
    rootPath: manifestPath,
    files: new Map(yaml.map((f) => [f.path, f.content])),
    prompts: new Map(files.map((f) => [f.path, f.content])),
  });
  if (plan.status === 'refused') throw new Error(`The split of the starter into one file per agent refused (${plan.code}): ${plan.error}`);
  if (plan.status === 'unchanged') return files;
  const written = new Map(plan.files.map((f) => [f.path, f.content]));
  const removed = new Set(plan.removes);
  const kept = files.filter((f) => !removed.has(f.path)).map((f) => (written.has(f.path) ? { ...f, content: written.get(f.path)! } : f));
  const added = plan.files.filter((f) => !files.some((g) => g.path === f.path)).map((f) => ({ path: f.path, content: f.content }));
  return [...kept, ...added];
}
