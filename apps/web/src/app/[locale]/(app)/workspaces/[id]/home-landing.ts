/**
 * Where `/workspaces/<id>` lands. One answer for both of the page's navigations
 * (the landing redirect and the `?q=` strip), so they cannot race.
 *
 * - `wait`: draw nothing and navigate nowhere yet (a flag is loading).
 * - `review`: open the workspace's Review page: what needs the person,
 *   ranked, is the home.
 * - `space`: open the person's own space (`/chat`, their chat with My
 *   Kortix); a `?q=` prompt rides in the prefill store.
 * - `home`: project home. When the person asked for a new session
 *   (`newSessionHref`: the sidebar Sessions `+`, Cmd+J), or came with a prompt
 *   to send while Spaces is off.
 */
export type HomeLanding = { kind: 'wait' } | { kind: 'review' } | { kind: 'space' } | { kind: 'home' };

export function resolveHomeLanding(input: {
  flagLoading: boolean;
  channelsOn: boolean;
  /** `?new=1` (`isNewSessionRequested`): the new-session composer, never Review or the space. */
  newSessionRequested?: boolean;
  /** `?q=<prompt>` (`/workspaces/start`): a prompt to send, so a composer, never Review. */
  promptPending?: boolean;
}): HomeLanding {
  if (input.newSessionRequested) return { kind: 'home' };
  // Review is the home (the `review_home` flag graduated on 2026-12-15).
  if (!input.promptPending) return { kind: 'review' };
  if (input.flagLoading) return { kind: 'wait' };
  if (!input.channelsOn) return { kind: 'home' };
  // `/chat` creates the personal space on its first open: nothing to wait for.
  return { kind: 'space' };
}
