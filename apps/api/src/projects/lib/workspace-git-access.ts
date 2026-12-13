/**
 * Owner decision M1 (Drive-style Access Plan A4.5): with `path_access` on,
 * git is admin-only.
 *
 * In view mode ({@link repositoryAccessDecidedByView}: the flag on, the
 * workspace seeded, its config volume serving it) the workspace repository
 * holds every agent, prompt and config file, so a clone would bypass every
 * view. Clone, fetch, pull and push through the Git proxy, the project
 * snapshot, a raw git token and a collaborator invite need manage at the root
 * (`mayUseWorkspaceGit`, iam/path-access.ts): workspace owners and admins. A
 * session or an agent never gets the repository (its box holds its view, A5).
 * People reach files through Files and `kortix config pull` / `kortix config
 * push`.
 *
 * Outside view mode nothing here runs a query: the flag off and an unseeded
 * workspace keep the rule of today. The operation's own IAM action (a
 * person's `project.gitops.push`, a key's scope, a policy condition) is still
 * asked by the caller: M1 only removes access.
 */
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { authorize, objectRuleFor } from '../../iam/authorize';
import {
  agentOfTree,
  configReadWrites,
  configTreeSource,
  generalAccessOn,
  GIT_NEEDS_MANAGE_CODE,
  GIT_NEEDS_MANAGE_MESSAGE,
  levelTreePath,
  loadConfigPrincipal,
  loadRootAccessFacts,
  mayUseWorkspaceGit,
  pathAccessSeedOf,
  pathLevel,
  skillSlugOfTree,
  type ConfigAccessFacts,
} from '../../iam/path-access';
import { levelOpensPath } from '../config-source/config-paths';
import type { ResourceDenier } from './project-resources';
import type { ProjectRow } from './serializers';
import { repositoryAccessDecidedByView, type ViewedProject } from './session-repository-access';

export { GIT_NEEDS_MANAGE_CODE, GIT_NEEDS_MANAGE_MESSAGE };

/**
 * May `actor` use the workspace repository of `project` in view mode? True
 * outside view mode, with no query.
 *
 * The built-in Member role keeps `project.gitops.read` only for workspaces
 * outside view mode (`path_access` off, or on but unseeded), where it reads
 * the repository's history and change requests as today. M1 says members
 * lose it; the role definitions stay unchanged (A4.5, Q6). In view mode this
 * gate refuses a member the repository, and a history read keeps only the
 * files the member may read ({@link viewHistoryHides}).
 */
export async function workspaceGitAllowed(actor: Actor, project: ViewedProject): Promise<boolean> {
  if (!(await repositoryAccessDecidedByView(project))) return true;
  return mayUseWorkspaceGit(await loadRootAccessFacts(actor, project.projectId, project.manifestPath ?? 'kortix.yaml'));
}

/** The `403 git_needs_manage` refusal of a route; Hono renders its JSON body. */
export class GitNeedsManageError extends HTTPException {
  readonly code = GIT_NEEDS_MANAGE_CODE;
  constructor() {
    super(403, {
      message: GIT_NEEDS_MANAGE_MESSAGE,
      res: new Response(JSON.stringify({ error: GIT_NEEDS_MANAGE_MESSAGE, code: GIT_NEEDS_MANAGE_CODE, status: 403 }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    });
  }
}

/** Throws {@link GitNeedsManageError} when {@link workspaceGitAllowed} refuses `actor`. */
export async function assertWorkspaceGitAllowed(actor: Actor, project: ViewedProject): Promise<void> {
  if (!(await workspaceGitAllowed(actor, project))) throw new GitNeedsManageError();
}

/**
 * The files a history read leaves out for `actor` in view mode (M1): the
 * diff of a commit or a config version (`GET /commits/:sha/diff`) and of a
 * change request (`GET /change-requests/:crId/diff`), a commit's files, a
 * path's commit list, a compare's counts and a merge preview's conflicts,
 * which `project.gitops.read` opens. For the same caller and path, a history
 * read names a file exactly where the file reads serve it (A4.1, M1), from
 * the same tests:
 * - only a path a level opens (`levelOpensPath`: a config path of the
 *   served manifest, `levelReadRules`), the test of the Files tree and of
 *   the raw file routes' gate and read scope: a file the manifest does not
 *   name (`docs/open.md`) and workspace content (`memory/`, `apps/<name>/`)
 *   are `/Project`'s, and a config grant does not open them;
 * - the caller's level at read or above (`pathLevel`): its rule with IAM's
 *   real `project.file.read` answer (never an assumed yes) and the config
 *   grants that reach it, with the write actions a read counts
 *   (`configReadWrites`, the Files tree's): none without the read. With
 *   stored general access (A2.12) a person's general rows are the rule
 *   (`personRule`), after the test above.
 * A person who may accept a suggestion (AD17: write on every path it
 * changes) holds that write through a grant, so reads all of it. The
 * route's agent and skill scope still applies on top (`resourceDenierAtRef`).
 *
 * Null, with no query outside view mode: the read is today's. Null also for
 * a caller with `project.file.read` (an owner, an admin, a manager): its
 * rule reads every path, workspace content included.
 *
 * `byName`: also the file of an agent or a skill IAM closes to `actor`, by
 * the name its path takes ({@link closedByName}), unless a config grant
 * opens it: for a record that names agents and skills with no file to scope
 * by (a held change's, {@link viewHeldRecordHides}).
 *
 * `levelOnly`: the reader reads by its level alone, `project.file.read` or
 * not (Drive-style Access Plan A4.6, A4.7): an agent session in view mode
 * (lib/http-project-access.ts `sessionReadsConfigOnly`), whose seeded agent
 * reads by its config grants only, and the writer a sentence may name a
 * file to. IAM's real `project.file.read` answer is its rule's read term;
 * only a path a level opens is read, never workspace content. In view mode
 * only: null outside it, with no query.
 */
export async function viewHistoryHides(actor: Actor, project: ProjectRow, byName = false, levelOnly = false): Promise<((path: string) => boolean) | null> {
  if (!(await repositoryAccessDecidedByView(project))) return null;
  const may = async (action: string) => (await authorize(actor, action, { type: 'project', id: project.projectId })).allowed;
  const fileRead = await may(PROJECT_ACTIONS.PROJECT_FILE_READ);
  if (fileRead && !levelOnly) return null;
  // Without `project.file.read` no write action counts, and no query asks one.
  // Loaded on use: the config store modules must not load with the git proxy's modules.
  const { levelReadRules } = await import('./config-volume-head');
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  const [principal, writes, opens, hidden] = await Promise.all([
    // Stored general access (A2.12, the row, no query): a person's general rows stand for the rule, as in the Files tree.
    loadConfigPrincipal(actor, project.projectId, { general: generalAccessOn(project.metadata) }),
    configReadWrites(fileRead, may),
    levelReadRules(project),
    byName ? closedByName(actor, project.projectId, root) : null,
  ]);
  const access: ConfigAccessFacts = {
    ...principal,
    root,
    fileRead,
    seeded: pathAccessSeedOf(project.metadata) !== null,
  };
  return (path) => !levelOpensPath(path, opens) || pathLevel({ config: { writes, hidden, access } }, 'config', path) === 'none';
}

/**
 * The files of an agent or a skill IAM closes to `actor` in `projectId`
 * (`objectRuleFor`, the rule of the agent and skill scope), by the name the
 * path takes: an agent's file or prompt (`/Agents/<name>.yaml`), a file of
 * skill folder `/Skills/<slug>`. Null when IAM closes none (two IAM answers).
 */
async function closedByName(actor: Actor, projectId: string, root: string): Promise<((path: string) => boolean) | null> {
  const [agent, skill] = await Promise.all([objectRuleFor(actor, projectId, 'agent'), objectRuleFor(actor, projectId, 'skill')]);
  if (agent.everyUsable && skill.everyUsable) return null;
  return (path) => {
    const tree = levelTreePath(path, root);
    const name = agentOfTree(tree);
    if (name !== null) return !agent.usable(name);
    const slug = skillSlugOfTree(tree)?.split('/')[0];
    return slug ? !skill.usable(slug) : false;
  };
}

/**
 * {@link viewHistoryHides} on Files tree paths (`/Agents/<name>.yaml`,
 * `/Skills/<slug>`, `/Config/<path>`), an agent or a skill IAM closes to
 * `actor` included (`byName`), as the request's diff leaves its file out:
 * what a held change's record (`metadata.held_change`) leaves out for
 * `actor` (projects/change-requests.ts `heldRecordFor`), and the held
 * changes a list filtered by a hidden path names (none). A tree path that
 * maps to no config path is hidden. Null, with no query outside view mode,
 * and for a caller with `project.file.read` (unless `levelOnly`, as
 * {@link viewHistoryHides}): the record is served whole.
 */
export async function viewHeldRecordHides(actor: Actor, project: ProjectRow, levelOnly = false): Promise<((tree: string) => boolean) | null> {
  const hides = await viewHistoryHides(actor, project, true, levelOnly);
  if (!hides) return null;
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  return (tree) => {
    const path = configTreeSource(tree, root);
    return path === null || hides(path);
  };
}

/** `denier` with the files of {@link viewHistoryHides} denied too; `denier` itself when `hides` is null. */
export function withViewHides(denier: ResourceDenier | null, hides: ((path: string) => boolean) | null): ResourceDenier | null {
  if (!hides) return denier;
  return {
    isDenied: (path) => hides(path) || (denier?.isDenied(path) ?? false),
    containsDenied: (subtree) => hides(subtree) || (denier?.containsDenied(subtree) ?? false),
    denied: denier?.denied ?? [],
  };
}
