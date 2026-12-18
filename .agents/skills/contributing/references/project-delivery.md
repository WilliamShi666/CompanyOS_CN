## Default delivery: verify in your box, self-merge to `dev`, verify on dev

Follow the [delivery procedure](../../../../.agents/skills/contributing/references/delivery.md)
for the numbered rules, evidence and commands.

1. Work on the canonical branch in its worktree.
2. Verify locally. Client-facing runtime contracts require a real session.
3. Use **contributing** for the PR into `dev` and **create-pr** for English
   title and body. Only add `test` or `preview` for an explicit run.
4. Merge `dev` into the canonical branch daily.
5. Self-merge with squash once verified and mergeable. Resolve failing checks
   or prove they are unrelated. Do not wait for approval to merge into `dev`.
6. Confirm the entire client-facing contract locally before merging and
   again on dev afterwards.
7. For a configured project deployment, verify the target repository and
   environment, then verify the merge SHA on each changed surface.
8. Repeat the changed behavior on that deployment. Report any verification
   gap. Never use an upstream deployment as proof for this project.
