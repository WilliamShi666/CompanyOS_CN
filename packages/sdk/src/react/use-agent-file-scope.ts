/**
 * Which of your own files new sessions of an agent see (flag `path_access`,
 * Drive-style Access Plan A6.7, decision AD25), reactive: the read and the
 * save over `getAgentFileScope` / `setAgentFileScope`.
 *
 * The default is per person and per agent: it changes no one else's sessions
 * and not the agent. A session copies it when it is created, so a save
 * reaches only sessions started after it. Your `Memory` folder stays in every
 * scope.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type AgentFileScope, getAgentFileScope, setAgentFileScope } from '../core/rest/projects-client/agent-file-scope';
import { contract } from './query-contracts';
import { qk } from './query-keys';
import { useFeatureFlag } from './use-feature-flag';

/**
 * Your saved file scope for `agentName`. Sends no request while the
 * workspace's `path_access` is off (the route answers 404 then), or without a
 * workspace or an agent. `data.file_scope`: `null` none saved (a new session
 * sees your whole folder), `[]` none of your files, else the picked paths.
 */
export function useAgentFileScope(
  projectId: string | null | undefined,
  agentName: string | null | undefined,
  options?: { enabled?: boolean },
) {
  const flag = useFeatureFlag(projectId, 'path_access');
  return useQuery({
    queryKey: qk.project.agentFileScope(projectId ?? '', agentName ?? ''),
    queryFn: (): Promise<AgentFileScope> => getAgentFileScope(projectId!, agentName!),
    enabled: flag.enabled && !!projectId && !!agentName && options?.enabled !== false,
    ...contract('config'),
  });
}

/**
 * Save your file scope for `agentName` (paths relative to your own folder,
 * `[]` for none of your files) or remove it (`null`: your whole folder
 * again). On success `useAgentFileScope` answers the saved value at once.
 */
export function useSetAgentFileScope(projectId: string, agentName: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (fileScope: string[] | null): Promise<AgentFileScope> =>
      setAgentFileScope(projectId, agentName, fileScope),
    onSuccess: (saved: AgentFileScope) => {
      queryClient.setQueryData(qk.project.agentFileScope(projectId, agentName), saved);
    },
  });
}
