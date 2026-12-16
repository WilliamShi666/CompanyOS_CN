# Branch and worktree policy

Use the [project base](../../../../AGENTS.md#repository-and-remotes) explicitly.
In this checkout append `--from custom/dev` to the create command below.

## First, at session start: which canonical branch are you in?

Every change belongs to **one canonical branch** — the branch for whatever is
being worked on. One canonical branch, one worktree. Establish which one you are
in before any non-trivial change. **Do not create a branch by reflex.**

1. **Join the canonical branch that already exists** for this work. List them
   with `git worktree list` and `git branch -r`. If the work continues, extends,
   fixes, or cleans up something already in flight, it belongs on that branch.
   Ask the user which branch when it is not obvious.
2. **Start a new canonical branch** only when the work is genuinely a new thing.
   Give it its own worktree: `pnpm worktree create --name <slug> --yes
   --no-start`, then do all edits and runs under `../suna-<slug>`. Add `--db`
   when the work needs migrations, destructive data work, or schema drift: it
   copies the primary local database into the worktree's own database
   (`kortix_wt_<slug>`, ~5 s, no extra containers). `--full-supabase` (a whole
   Supabase stack, ~0.75 GB RAM) is only for independent auth/storage config.
   See the **worktree** skill.
3. **Never switch a worktree you did not create.** It belongs to one session and
   its canonical branch. The pre-commit hook refuses a commit on any other branch
   there (`scripts/check-worktree-branch.sh`). A throwaway probe branch goes in a
   private `git worktree add` in your scratchpad.
4. **The primary checkout** (`pnpm dev`, web `3000` / api `8008`) is for running
   and investigating. Do not park feature work there.
5. **Run `pnpm test` only from a worktree that has `.kortix-worktree.json`.** The
   runner reads its ports from that marker. A bare `git worktree add` has none,
   so its test stack takes the primary ports and talks to another session's
   `pnpm dev`, causing requests to fail.
6. **Never kill a process you did not start.** Many sessions share this machine.
   Kill by PID from your own process tree, or by a pattern that contains your
   own worktree or scratchpad path. Never by a bare pattern such as
   `pkill -f "bun test"`, and never in a loop. Need CPU? Lower your own
   concurrency (`KE2E_API_WORKERS`, `KORTIX_DB_SUITE_WORKERS`) or ask the user.
   A broad kill loop can terminate unrelated builds and test runs.

**Pack more into one branch, not less.** A follow-up fix, a rename cleanup, a
stale-reference sweep, and the change that caused them all belong on the same
branch and land together. Splitting one objective across several branches is how
a half-finished cutover reaches `dev` in pieces — each piece green alone, the
whole thing broken.

Sub-branches are allowed. Agents may cut working branches off the canonical
branch and merge back into it. **A sub-branch never opens a PR against `dev`.**
Only the canonical branch does.

Carve-outs where you just proceed: read-only investigation and questions, and
trivial single-file typo/comment fixes on the current branch.
