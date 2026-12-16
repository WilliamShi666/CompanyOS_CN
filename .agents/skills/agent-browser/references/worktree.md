# Browser sessions in a worktree

## Driving the real UI (agent-browser)

- **agent-browser is the browser for every agent task in this repo.** Use it
  before chrome-devtools MCP, Playwright MCP, or any other built-in browser
  tool. Playwright stays the engine of the committed browser test suite only.
- The installed skill is a stub. Load the guide that matches the CLI version:
  `agent-browser skills get core` (`--full` adds the command reference).
- Use one named session per worktree:
  `agent-browser session id --scope worktree --prefix <task>`, then pass
  `--session <id>` on every command. Keep every `AGENT_BROWSER_*` variable the
  same for all commands in a session. A per-command change relaunches the
  browser and drops the open page.
- Routes are auth-gated (`/dashboard`, `/projects/*` → redirect to `/auth`
  unauthenticated). Seed a user using the [local stack guide](../../testing/references/local-stack.md).
  Sign in via the `/auth` form. On a PR preview, the magic link arrives in the preview's Mailpit API
  (`<origin>/_mailpit/api/v1`)
  (the **contributing** skill has the script).
- Next.js dev compiles routes on first hit — first navigation to a cold route
  can take 30–60s; warm it with `curl` or use a generous navigation timeout.
- `agent-browser doctor` diagnoses launch and recording problems. Recording
  needs ffmpeg with libvpx and libx264.
