/**
 * Which agent a channel post addresses (flag `kortix_v2_ux`). The API reads
 * the same rule when `agent_name` is absent (`PostChannelMessageBody` in
 * `@kortix/api-contract` board.ts): the first `@name` that names an agent of
 * the channel, else, for a top-level post, the channel's lead agent. The
 * composer sends it explicitly, so a chip picked from the `@` menu and a
 * typed `@name` wake the same agent, and a plain post shows its lead agent
 * working at once. Pure.
 */

/** Trailing punctuation a typed `@name` may carry ("@writer," "@writer?"). */
const TRAILING = /[.,;:!?)\]}'"]+$/;

/**
 * The channel agent a post addresses: the first agent chip that names one of
 * `agents`, else the first `@name` in `text` (at its start or after
 * whitespace, case-insensitive, trailing punctuation dropped). A new
 * top-level post (`topLevel`) that names none goes to the channel's lead
 * agent, the first of `agents` (`leadAgent`); a thread reply never does. Null:
 * the post wakes no agent (a reply that names none, or a channel with no agents).
 */
export function addressedAgent(
  text: string,
  mentions: readonly { kind: string; label: string }[] | undefined,
  agents: readonly string[],
  { topLevel = false }: { topLevel?: boolean } = {},
): string | null {
  const named = namedAgent(text, mentions, agents);
  return named ?? (topLevel ? leadAgent(agents) : null);
}

/** The channel's lead agent: the first of its agents. It answers every top-level post that names no agent. Null: no agents. */
export function leadAgent(agents: readonly string[]): string | null {
  return agents[0] ?? null;
}

/** The first agent of `agents` a chip or a typed `@name` names; null for none. */
function namedAgent(text: string, mentions: readonly { kind: string; label: string }[] | undefined, agents: readonly string[]): string | null {
  if (agents.length === 0) return null;
  const byName = new Map(agents.map((agent) => [agent.toLowerCase(), agent]));
  for (const mention of mentions ?? []) {
    if (mention.kind !== 'agent') continue;
    const hit = byName.get(mention.label.toLowerCase());
    if (hit) return hit;
  }
  for (const match of text.matchAll(/(^|\s)@([^\s@]+)/g)) {
    const hit = byName.get((match[2] ?? '').replace(TRAILING, '').toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * The `agent_name` a thread reply sends: none when the thread already has an
 * agent (the API wakes that agent, and a different explicit one is
 * `409 board_thread_agent`), else the agent the reply addresses. Pure.
 */
export function threadReplyAgent(addressed: string | null, threadAgent: string | null): string | null {
  return threadAgent ? null : addressed;
}

/** A channel's name as the UI writes it: `#name`. */
export function channelLabel(name: string): string {
  return `#${name}`;
}

/**
 * A typed channel name as the API accepts it (`BOARD_CHANNEL_NAME_RE`): lower
 * case, spaces and other separators as `-`, no leading `#`, at most 80
 * characters. Pure; an empty result means no valid name yet.
 */
export function normalizeChannelName(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[\s.]+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[-_]+/, '')
    .slice(0, 80);
}
