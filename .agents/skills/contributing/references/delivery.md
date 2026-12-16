# Delivering a change

Follow the [project remote rules](../../../../AGENTS.md#repository-and-remotes).
Use the project remote for the base branch, push and PR. Steps 7 and 8 below
describe upstream infrastructure only. They do not authorize operations on
the upstream repository or its environments.

## Default delivery: verify in your box, self-merge to `dev`, verify on dev

`dev` is the dev trunk. A merge does not deploy: dev deploys only on a deliberate
dispatch, but **merging to `dev` still lands your change in everyone's next
deploy and next `dev` checkout.** It is not a save point.

See the [testing policy](../../testing/references/verification.md) for mandatory local checks.

No hook or gate requires a test run before a push or a merge into `dev`. Write
a short result under `## Quick verification`. Keep compact fenced commands and actual
runner summaries there when evidence gates require them (collapsed blocks are allowed).
Link verbose logs in PR comments or evidence. The body uses only `## Demo video` and `## Quick verification` (a few
actionable bullets), as defined by `.github/pull_request_template.md`. This changes
presentation only, not testing, safety or reviewer/merge gates. A diff that no test reads (docs, a skill,
a standalone script) needs no run. When the nightly run or the release suite
turns red on your change, you fix forward on `dev` the same day.

1. Work on the canonical branch in its worktree. Commit as often as you want.
2. Verify in your box, with real inputs and outputs. Run T0 and the tests that
   cover the change ([verification](../../testing/references/verification.md)). Start the worktree's stack
   (`pnpm worktree start <slug>`) and drive the changed behavior through it: the
   HTTP route, the real CLI process, or the page with agent-browser. Nothing
   before the release suite at Promote to Production catches what you skip.
3. Open the PR against `dev` and follow the **contributing** skill: it attaches
   the demo video you recorded against your local stack. Write the title and
   body with the **create-pr** skill: English only, for a human reviewer who
   decides "merge or iterate" without reading the diff. Do not add `test` or `preview` unless you need that one explicit run.
4. Merge `dev` into the canonical branch daily. A branch that diverges for weeks
   detonates on merge exactly like a 1,500-line PR does.
5. **Self-merge to `dev` when the change is verified. Do not wait for the
   user's approval.** Speed matters: a verified change that sits unmerged is
   waste. Verified means all of these are true:
   - the relevant local checks ran with real inputs and outputs (rule 2), and
     they passed;
   - the PR is mergeable (no conflict);
   - rule 6 holds when the change touches a client-facing runtime contract.
   A failing check blocks the merge until you fix it or state why it is
   unrelated (for example, the same test fails on `dev`). Squash-merge
   (`gh pr merge <pr> --squash`), then finish rules 7 and 8. A merge is not
   the end of the work: dev verification is still yours.
   The only machine-enforced rule on `dev` and `staging` is that every change
   arrives through a pull request — no required approvals, no required status
   checks, no bypass actors. The bar is what you verified.
   **The release gates do not change.** Merging into `staging` or `prod`,
   running Promote to Production, and moving the `:stable` tag each need the
   user's explicit approval (the **kortix-release** skill).
6. **A change to a client-facing runtime contract** — the `@kortix/sdk` public
   surface, session/thread transport, the streaming protocol — merges only after
   the whole objective ran through a real session on your local stack, and runs
   again on dev after the merge (rule 8). Green tests are not the bar. Someone
   used it.
7. After the merge, deploy dev yourself: `gh workflow run deploy-dev.yml
   --repo kortix-ai/CompanyOS -f surface=changed` (`all` or `frontend` force a
   rebuild). Deploys queue, they never cancel. Wait for the run to finish.
   `/health` on every changed surface must serve the merge SHA: a successful
   `/health` response alone is not deployment proof. The run comments "Live on
   dev" on the merged pull request, and "Not live on dev yet" names the
   surface that failed. The surfaces and their checks are in
   `.github/workflows/deploy-dev.yml`. The merge push runs no suite. The
   nightly `Tests` run on `dev` comments the failing lanes and every commit
   since the last green run, once per new set of failing lanes. The author
   whose commit broke `dev` fixes forward the same day. If `dev` is still red
   1 hour after the comment, anyone may revert the culprit PR. The release
   suite at Promote to Production runs the same lanes and blocks the release.
8. Re-run the user-visible behavior against `https://dev.kortix.com` and/or
   `https://dev-api.kortix.com`. Prefer the real Kortix CLI configured for the
   dev API for CLI/project/session flows, and direct authenticated HTTP calls for
   API contracts. For web behavior, drive the deployed UI and assert its network
   request plus visible result.

Local verification and dev verification are both required. A local pass does
not replace dev, and a dev smoke test does not replace focused local tests.
Record the branch, PR, local commands and output, merge SHA, deploy run,
deployed SHA evidence, and the exact dev command or interaction in the final
response.
