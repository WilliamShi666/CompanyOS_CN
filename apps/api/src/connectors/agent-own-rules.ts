/**
 * An agent's own rule set on one connector, written inline in its block
 * (`agents.<a>.policy_sets.<slug>: { description, policies }`, decision
 * AD41) and stored as the `@<agent>` set. With `path_access` on, the policy
 * set routes write it when they name `@<agent>` (Drive-style Access Plan
 * A7.4): a change of the agent's file, so the writer's level there decides
 * (manage saves, a lower level makes a suggestion: `applyConfigChange`).
 * With the flag off the routes refuse `@` names as before.
 *
 * - Create (`PUT .../policy-sets/@<agent>`): the inline table, `policies: []`
 *   or a template's rules. On a built-in connector the table is also what the
 *   agent runs under (`policy_sets.<slug>` names its set). A key that names a
 *   shared set (a string) answers 409 {@link AGENT_SET_ASSIGNED_CODE}: the
 *   agent runs under that set, and only an access change replaces it.
 * - Rules (`PUT .../policies?policy_set=@<agent>`): the table's `policies`.
 * - Delete (`DELETE .../policy-sets/@<agent>`): the table. 409
 *   `policy_set_in_use` while an account entry names it (`own`); on a
 *   built-in connector the agent runs under the base rules again.
 */
import { AGENT_OWN_POLICY_SET_PREFIX, MAX_RULES_PER_POLICY_SET, OWN_POLICY_SET_REF, POLICY_SETS_UNSUPPORTED_PROVIDERS } from '@kortix/manifest-schema';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import type { ConfigWriterRef, ConnectorPolicySpec } from '../projects/surface';
import { canonicalConnectorAlias } from '../shared/connector-alias';
import { mutateProjectConnectorManifest, type CrudResult, type EditableManifest, type ManifestMutationResult } from './manifest-mutation';
import { cleanRules, connectorEntries } from './manifest-policies';
import { isPrototypeKey, isRequestAgentName, ownValue } from './request-names';

/** The 409 of creating an agent's own set where it runs under a shared set: an access change replaces that. */
export const AGENT_SET_ASSIGNED_CODE = 'agent_policy_set_assigned';

/**
 * The agent an `@<agent>` set name names, or null for any other name: a
 * name that is no agent name of the manifest, or a key of Object.prototype
 * (`@__proto__`, `@constructor`, `@prototype`). The route then answers it as
 * any set name that is not one (400 `invalid_policy_set_name`).
 */
export function agentOfOwnSet(name: string | null | undefined): string | null {
  if (!name?.startsWith(AGENT_OWN_POLICY_SET_PREFIX)) return null;
  const agent = name.slice(AGENT_OWN_POLICY_SET_PREFIX.length);
  return isRequestAgentName(agent) ? agent : null;
}

type Table = Record<string, unknown>;
const tableOf = (value: unknown): Table | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Table) : null);

const refuse = (status: number, code: string, error: string, extra: Table = {}) => ({ ok: false as const, status, code, error, body: { error, code, ...extra } });

/**
 * The agent's block and its `policy_sets` key for connector `slug`, or the
 * refusal: no agent, an undeclared connector, one that carries no set. The
 * block is an own key of `agents` only: an inherited name (`__proto__`)
 * is no agent. A slug that is a key of Object.prototype is no connector,
 * so the write of `policy_sets[slug]` never reaches the prototype.
 */
function target(manifest: EditableManifest, slug: string, agent: string): { block: Table; key: string | null } | ReturnType<typeof refuse> {
  const block = tableOf(ownValue(tableOf(manifest.raw.agents), agent));
  if (!block) return refuse(404, 'agent_not_found', `No agent "${agent}" in kortix.yaml.`);
  const wanted = canonicalConnectorAlias(slug);
  if (isPrototypeKey(wanted)) return refuse(404, 'connector_not_found', 'connector not found');
  if (!isBuiltInConnector(wanted)) {
    const entry = connectorEntries(manifest).find((candidate) => typeof candidate?.slug === 'string' && canonicalConnectorAlias(candidate.slug.trim()) === wanted);
    if (!entry) return refuse(404, 'connector_not_found', 'connector not found');
    const provider = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
    if ((POLICY_SETS_UNSUPPORTED_PROVIDERS as readonly string[]).includes(provider)) {
      return refuse(400, 'policy_sets_unsupported', `${provider} connectors cannot carry policy sets`);
    }
  }
  const key = Object.keys(tableOf(block.policy_sets) ?? {}).find((candidate) => canonicalConnectorAlias(candidate.trim()) === wanted) ?? null;
  return { block, key };
}

const notFound = (slug: string, agent: string) => refuse(404, 'policy_set_not_found', `connector "${slug}" has no policy set "${AGENT_OWN_POLICY_SET_PREFIX}${agent}"`);

function mutate(projectId: string, accountId: string, slug: string, agent: string, writer: ConfigWriterRef, change: (manifest: EditableManifest) => ManifestMutationResult): Promise<CrudResult> {
  return mutateProjectConnectorManifest(projectId, accountId, `the rules of agent ${agent} on ${slug} were being saved`, change, slug, writer);
}

/** Create agent `agent`'s own set on `slug`, or change its description (`undefined` keeps it); `policies` replaces its rules (a template). */
export async function upsertAgentOwnPolicySet(
  projectId: string,
  accountId: string,
  slug: string,
  agent: string,
  description: string | null | undefined,
  policies: ReadonlyArray<{ match: string; action: string }> | undefined,
  writer: ConfigWriterRef,
): Promise<CrudResult & { created?: boolean }> {
  let created = false;
  const result = await mutate(projectId, accountId, slug, agent, writer, (manifest) => {
    const found = target(manifest, slug, agent);
    if ('ok' in found) return found;
    const sets = tableOf(found.block.policy_sets) ?? {};
    const current = found.key === null ? undefined : sets[found.key];
    if (typeof current === 'string') {
      return refuse(409, AGENT_SET_ASSIGNED_CODE, `Agent "${agent}" runs ${slug} under the rule set "${current}". Give it its own rules from its Connectors view, then edit them.`);
    }
    const set: Table = { ...(tableOf(current) ?? {}) };
    created = tableOf(current) === null;
    if (description !== undefined) {
      if (description && description.trim()) set.description = description.trim();
      else delete set.description;
    }
    if (policies) set.policies = policies.map((rule) => ({ match: rule.match, action: rule.action }));
    // An inline set needs `policies` (`[]` for none): a set with no key reads as an error, never as the base rules.
    if (!Array.isArray(set.policies)) set.policies = [];
    if (!created && description === undefined && !policies) return { ok: true, commitMessage: null };
    sets[found.key ?? slug] = set;
    found.block.policy_sets = sets;
    return { ok: true, commitMessage: created ? `chore: add the own ${slug} rules of agent ${agent}` : `chore: update the own ${slug} rules of agent ${agent}` };
  });
  return result.ok ? { ...result, created } : result;
}

/** Replace the rules of agent `agent`'s own set on `slug` (404 `policy_set_not_found` while it has none). */
export async function setAgentOwnPolicies(
  projectId: string,
  accountId: string,
  slug: string,
  agent: string,
  policies: ConnectorPolicySpec[],
  writer: ConfigWriterRef,
): Promise<CrudResult> {
  const clean = cleanRules(policies);
  if (!clean.ok) return clean;
  if (clean.rules.length > MAX_RULES_PER_POLICY_SET) return { ok: false, error: `at most ${MAX_RULES_PER_POLICY_SET} rules per policy set`, status: 400 };
  return mutate(projectId, accountId, slug, agent, writer, (manifest) => {
    const found = target(manifest, slug, agent);
    if ('ok' in found) return found;
    const set = found.key === null ? null : tableOf(tableOf(found.block.policy_sets)![found.key]);
    if (!set) return notFound(slug, agent);
    set.policies = clean.rules;
    return { ok: true, commitMessage: `chore: update the own ${slug} rules of agent ${agent}` };
  });
}

/** Delete agent `agent`'s own set on `slug`: 409 `policy_set_in_use` while one of its accounts runs under it (`own`). */
export async function deleteAgentOwnPolicySet(projectId: string, accountId: string, slug: string, agent: string, writer: ConfigWriterRef): Promise<CrudResult> {
  return mutate(projectId, accountId, slug, agent, writer, (manifest) => {
    const found = target(manifest, slug, agent);
    if ('ok' in found) return found;
    const sets = tableOf(found.block.policy_sets)!;
    if (found.key === null || !tableOf(sets[found.key])) return notFound(slug, agent);
    const wanted = canonicalConnectorAlias(slug);
    const usedByAccount = Object.entries(tableOf(found.block.accounts) ?? {}).some(
      ([key, list]) => canonicalConnectorAlias(key.trim()) === wanted && Array.isArray(list) && list.some((entry) => tableOf(entry)?.policy_set === OWN_POLICY_SET_REF),
    );
    if (usedByAccount) {
      return refuse(409, 'policy_set_in_use', `policy set "${AGENT_OWN_POLICY_SET_PREFIX}${agent}" is used by "${agent}". Give its accounts another set first.`, { agents: [agent] });
    }
    delete sets[found.key];
    if (Object.keys(sets).length === 0) delete found.block.policy_sets;
    return { ok: true, commitMessage: `chore: delete the own ${slug} rules of agent ${agent}` };
  });
}
