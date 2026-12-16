'use client';

/**
 * An agent's role: the most it can reach, set like a person's role. Members
 * lists it beside each person, and the agent page's Role view changes it.
 *
 * Stored as one role assignment on the agent's service account at the
 * workspace's project. No row is the default for agents (every permission an
 * agent may hold). What an agent does within its role is decided by its
 * rules on each connector (Allow, Ask, Block); people-only actions always ask.
 * Enforcement is server-side (`apps/api/src/iam/agent-principal.ts`).
 */

import {
  createAssignment,
  revokeAssignment,
  type AgentIdentity,
  type AssignmentInput,
  type ProjectRole,
  type RoleAssignment,
} from '@kortix/sdk';
import { invalidatePermissionProbes } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
  agentIdentitiesQueryKey,
  ceilingAssignments,
  projectAgentAssignmentsQueryKey,
  useAgentIdentities,
  useProjectAgentAssignments,
} from './agent-principals';
import { builtinRole, customRole, ROLE_NONE, roleValuesEqual, type RoleValue } from './role-select';

/** The role an agent's role rows give it: none = the default for agents. */
export function agentRoleValue(rows: readonly RoleAssignment[]): RoleValue {
  const first = rows[0];
  if (!first) return ROLE_NONE;
  return first.role_is_system ? builtinRole(first.role_key as ProjectRole) : customRole(first.role_id);
}

/** What changing an agent's role writes: revoke its role rows, then create one project row (none for the default). */
export function agentRoleWrites(
  rows: readonly RoleAssignment[],
  next: RoleValue,
  serviceAccountId: string,
  projectId: string,
): { revoke: string[]; create: AssignmentInput | null } {
  if (rows.length === 1 && roleValuesEqual(agentRoleValue(rows), next)) return { revoke: [], create: null };
  if (rows.length === 0 && next.kind === 'none') return { revoke: [], create: null };
  const base = { principal: { type: 'service_account' as const, id: serviceAccountId }, scope: { type: 'project' as const, id: projectId } };
  return {
    revoke: rows.map((r) => r.assignment_id),
    create:
      next.kind === 'builtin'
        ? { ...base, roleKey: next.role }
        : next.kind === 'custom'
          ? { ...base, roleId: next.roleId }
          : null,
  };
}

export interface AgentRole {
  agentName: string;
  identity: AgentIdentity;
  value: RoleValue;
  /** Set to a date: the role ends then. */
  expiresAt: string | null;
}

/**
 * Every agent identity of one project with its role, and the write. `hidden`
 * when the viewer may not read IAM (the reads answer 403): the role exists,
 * it is not theirs to see.
 */
export function useAgentRoles(accountId: string | undefined, projectId: string) {
  const queryClient = useQueryClient();
  const identities = useAgentIdentities(accountId);
  const assignments = useProjectAgentAssignments(accountId, projectId);
  const roles = useMemo<AgentRole[]>(
    () =>
      (identities.data ?? [])
        .filter((i) => i.project_id === projectId && i.agent_name)
        .map((identity) => {
          const rows = ceilingAssignments(assignments.data, identity.service_account_id, projectId);
          return {
            agentName: identity.agent_name as string,
            identity,
            value: agentRoleValue(rows),
            expiresAt: rows[0]?.expires_at ?? null,
          };
        })
        .sort((a, b) => a.agentName.localeCompare(b.agentName)),
    [identities.data, assignments.data, projectId],
  );

  const setRole = useMutation({
    mutationFn: async ({ agentName, next }: { agentName: string; next: RoleValue }) => {
      const identity = roles.find((r) => r.agentName === agentName)?.identity;
      if (!accountId || !identity) throw new Error(`No identity for agent ${agentName}`);
      // Only rows at this project: an account-wide row covers every project and stays.
      const rows = ceilingAssignments(assignments.data, identity.service_account_id, projectId).filter(
        (r) => r.scope_type === 'project',
      );
      const writes = agentRoleWrites(rows, next, identity.service_account_id, projectId);
      for (const id of writes.revoke) await revokeAssignment(accountId, id);
      if (writes.create) await createAssignment(accountId, writes.create);
    },
    onSettled: () => {
      void invalidatePermissionProbes(queryClient, { accountId });
      void queryClient.invalidateQueries({ queryKey: projectAgentAssignmentsQueryKey(accountId, projectId) });
      void queryClient.invalidateQueries({ queryKey: agentIdentitiesQueryKey(accountId) });
      void queryClient.invalidateQueries({ queryKey: ['iam-assignments', accountId] });
    },
  });

  return {
    roles,
    isLoading: identities.isLoading || assignments.isLoading,
    hidden: identities.isError || assignments.isError,
    setRole,
  };
}
