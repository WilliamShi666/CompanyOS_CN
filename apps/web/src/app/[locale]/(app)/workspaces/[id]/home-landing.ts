/**
 * Where `/workspaces/<id>` lands. One answer for both of the page's navigations
 * (the landing redirect and the `?q=` strip), so they cannot race.
 *
 * - `wait`: draw nothing and navigate nowhere yet (the workspace row or a
 *   flag is loading).
 * - `review`: open the workspace's Review page: what needs the person,
 *   ranked, is the home.
 * - `space`: open the person's own space (`/chat`, their chat with My
 *   Kortix); a `?q=` prompt rides in the prefill store.
 * - `home`: project home. While the workspace is still in its setup: the home
 *   runs the setup wizard, which ends on the signup trial's card. When the
 *   person asked for a new session (`newSessionHref`: the sidebar Sessions
 *   `+`, Cmd+J), or came with a prompt to send while Spaces is off.
 */
export type HomeLanding = { kind: 'wait' } | { kind: 'review' } | { kind: 'space' } | { kind: 'home' };

export function resolveHomeLanding(input: {
  flagLoading: boolean;
  channelsOn: boolean;
  /** `?new=1` (`isNewSessionRequested`): the new-session composer, never Review or the space. */
  newSessionRequested?: boolean;
  /** `?q=<prompt>` (`/workspaces/start`): a prompt to send, so a composer, never Review. */
  promptPending?: boolean;
  /**
   * The workspace is not stamped onboarded (`metadata.onboarding_completed_at`),
   * so its setup is still to run. `null` while its row loads.
   */
  setupPending: boolean | null;
}): HomeLanding {
  if (input.newSessionRequested) return { kind: 'home' };
  // Review must not take the setup's place: the setup ends on the trial card.
  if (input.setupPending === null) return { kind: 'wait' };
  if (input.setupPending) return { kind: 'home' };
  // Review is the home (the `review_home` flag graduated on 2026-12-15).
  if (!input.promptPending) return { kind: 'review' };
  if (input.flagLoading) return { kind: 'wait' };
  if (!input.channelsOn) return { kind: 'home' };
  // `/chat` creates the personal space on its first open: nothing to wait for.
  return { kind: 'space' };
}
