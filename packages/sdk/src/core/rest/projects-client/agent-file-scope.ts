import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

// ── Which of your own files a session sees (flag `path_access`) ─────────────
// A session a person starts for themselves sees their own Files folder. The
// person may narrow that to some of its files and folders: per session
// (`file_scope` on create) or as a saved default per agent (these calls). A
// picked folder mounts in the box, a picked file arrives as a copy and its
// saves go back to Files. The person's `Memory` folder stays in every scope.
// The agent's own view never changes.

/** Your saved file scope for one agent. */
export interface AgentFileScope {
  agent_name: string;
  /**
   * Paths relative to your own folder (`notes`, `plan.md`). `null`: none
   * saved, a new session sees your whole folder. `[]`: none of your files.
   */
  file_scope: string[] | null;
  /** When you saved it. `null`: never saved. */
  updated_at: string | null;
}

const fileScopePath = (projectId: string, agentName: string) =>
  `/workspaces/${projectId}/agents/${encodeURIComponent(agentName)}/file-scope`;

/** Your saved file scope for `agentName`. 404 while the workspace's `path_access` is off. */
export async function getAgentFileScope(projectId: string, agentName: string): Promise<AgentFileScope> {
  return unwrap(await backendApi.get<AgentFileScope>(fileScopePath(projectId, agentName)));
}

/**
 * Save which of your files new sessions of `agentName` see: paths relative to
 * your own folder, `[]` for none, `null` to remove the default (your whole
 * folder again). A running session keeps the scope it was created with.
 */
export async function setAgentFileScope(projectId: string, agentName: string, fileScope: string[] | null): Promise<AgentFileScope> {
  return unwrap(await backendApi.put<AgentFileScope>(fileScopePath(projectId, agentName), { file_scope: fileScope }));
}
