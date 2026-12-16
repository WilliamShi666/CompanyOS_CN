# Protecting customer and confidential information

## NEVER write customer data or PII into anything we publish or commit

This is a hard rule. No exceptions, no "just this once", no "it's only
internal".

**Never write any of these:**

- customer or company names, and the names of their people;
- email addresses, phone numbers, or other personal data;
- real account, project, session, user, or sandbox IDs from prod, staging, or
  a customer deployment;
- customer repository names, hostnames, or URLs that contain any of the above;
- customer prompts, messages, files, or log lines;
- screenshots of a real customer workspace.

**Never write them into:**

- commits, commit messages, or branch names;
- PR titles, PR bodies, PR comments, or review comments;
- issues;
- code comments, test names, or test fixtures;
- docs, runbooks, skills, `AGENTS.md`, changelogs, or release notes;
- artifacts, Slack posts, or any public or team-visible text.

**Write the class instead:** "a customer reported", "an enterprise
workspace", "a prod session", `<session_id>`. Build test data from synthetic
values. Evidence that contains real data stays local: the gitignored
`output/` folder, your scratchpad, or the private agent memory. It never goes
into a tracked file.

**If you find customer data** in the tree or in a PR, remove it in the same
branch and say so. Do not rewrite history on `dev`. Report the SHA to the user
instead.

**A guard enforces this on every commit and push.**
`scripts/check-blocked-terms.sh` runs from `.githooks/pre-commit`,
`.githooks/commit-msg`, and `.githooks/pre-push`. It refuses any added line,
commit message, or pushed branch name that contains a blocked term. Matching is
case-insensitive and whole-word. The list is itself customer data, so it lives
encrypted in `apps/api/.env` as `BLOCKED_COMMIT_TERMS`, comma-separated.

- Add a customer the day they sign: `dotenvx set BLOCKED_COMMIT_TERMS
  "<existing>,<new>" -f apps/api/.env`. Read the current value first with
  `dotenvx get BLOCKED_COMMIT_TERMS -f apps/api/.env`.
- The guard decrypts through the Armor login (`dotenvx armor login`, dotenvx
  2.7.1+) or a checkout's `apps/api/.env.keys` (in a worktree, the primary's).
  Without a key it warns and allows.
- Deleting a line that contains a term is always allowed.
- Never bypass the guard with `--no-verify`. If it fires, remove the term.
- The hooks do not see PR titles, PR bodies, or comments. Those stay your
  responsibility.

## Commit messages and PR text are public forever: keep confidential context out

This repo is public. Anyone can read every commit message, branch name, PR
title, PR body, and PR comment. A commit pushed to a PR stays on GitHub after
its branch is deleted. The squash merge writes the PR title into the commit
message on `dev`. History on `dev` is never rewritten, so a line that lands
there stays public forever. Write as if a competitor and an attacker read it.
They can.

**Say what the code change does. Keep the context behind it vague.** The diff
is public anyway. The reasons, people, numbers, and systems behind it are
not.

**Leave out, in addition to customer data and PII (the rule above):**

- **Security detail before the fix is in prod.** No exploit path, no
  triggering input, no "any user could read X", no exposure window.
  Self-hosters run older versions, so a detailed message is a working
  exploit. Write `fix(auth): tighten session token scope checks`. Put the
  detail in the Linear issue or a private GitHub security advisory.
- **Internal infrastructure identifiers.** Cloud account IDs, ARNs, database
  hostnames and project refs, bucket names, internal IPs, dashboard and
  monitor IDs. Write the class: "the dev database", "the prod worker
  service".
- **Private links.** Linear, Slack, Sentry, PostHog, Miro, Notion, artifact,
  and document URLs. A Linear URL carries the issue title. Cite the bare key:
  `KRTX-1234`.
- **Business numbers.** Revenue, spend, vendor bills and discounts, margins,
  user, customer, and usage counts, growth figures. Public list prices are
  allowed.
- **Incident narrative.** Who was affected, how many, for how long, and the
  internal timeline. Write the fixed behavior: "a session keeps its replies
  after a re-open".
- **People and internal process.** Who approved, who asked, who caused a bug,
  what was said in Slack or on a call. Write the decision, not the person.
- **Plans not in the diff.** Roadmap, partners, deals, unannounced launches,
  and pricing changes.
- **Evidence from a real environment.** Paste output from your local stack or
  from synthetic data. Replace real IDs, hosts, and log lines with
  placeholders such as `<session_id>`.

**When in doubt, leave it out. Vague beats leaked.** The precision rules in
"How to communicate" apply to the code change: the route, the flag, the
status code. They never require confidential context.

**Tracked text is public too.** Docs, skills, the learnings ledger, and code
comments follow the same list. Keep the lesson and give sizes in rough
terms: "thousands of accounts", "hundreds of dollars a day". An identifier
that code needs to run stays in the code that uses it.

**Nothing checks this rule but you.** The blocked-terms guard above catches
only listed customer terms, and it never sees PR text. Read the title and
body once more before `gh pr merge`: either can end up in the commit
message.

**If confidential text reaches GitHub,** edit the PR title, body, or comment
at once, then delete the old revision from its edit history (the "edited"
menu). If it reached a commit on `dev`, do not rewrite history. Report the
SHA to the user.
