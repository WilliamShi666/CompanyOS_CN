/**
 * Stop the running Kortix agent so the box's supervisor starts a fresh one.
 *
 * Shared by the runtime-floor replacement path and explicit in-place restarts.
 * The agent binary is matched on its exact argv[1], so this command cannot
 * match the shell that runs it. The supervising entrypoint is deliberately not
 * touched: it owns the update rollback state and relaunches the agent after a
 * SIGKILL exit (137).
 *
 * SIGKILL is deliberate. A SIGTERM exit (143) ends an older supervisor instead
 * of relaunching the agent.
 */
export const GUEST_DAEMON_RESTART_TIMEOUT_MS = 20_000;

export function guestDaemonRestartCommand(): string[] {
  const script = [
    'killed=""',
    `for p in $(ps -eo pid=,args= | awk '$2 == "/opt/kortix/agent.current" || $2 == "/opt/kortix/agent.prev" || $2 == "/usr/local/bin/kortix-agent" {print $1}'); do kill -KILL "$p" 2>/dev/null && killed="$killed $p"; done`,
    `for p in $(ps -eo pid=,comm= | awk '$2 == "opencode" {print $1}'); do kill -KILL "$p" 2>/dev/null; done`,
    'echo "killed:${killed}"',
    '[ -n "$killed" ]',
  ].join('\n');
  return ['bash', '-c', script];
}
