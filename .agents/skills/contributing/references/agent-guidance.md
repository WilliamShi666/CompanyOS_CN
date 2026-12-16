# Maintaining agent instructions

## Skills live in `.agents/skills/`

Every repo skill is a directory in `.agents/skills/<name>/`. `.claude/skills/<name>` is a
symlink to it. Add a skill in `.agents/skills/`, then add the symlink. Third-party skills come
from `npx skills add` and are pinned in `skills-lock.json`. The PR procedure is the
**contributing** skill; the PR title and body are the **create-pr** skill. Browser work is the **agent-browser** skill.

The repository has no `docs/` tree. Put a runbook or spec in the skill that owns the
surface (`.agents/skills/<name>/references/`). Put an incident rule in the learnings
ledger. Link design detail and RCAs from the PR body to PR comments or evidence. Never cite a repo path that does
not exist. The pre-commit hook and `tests/unit/no-docs-tree.test.ts` reject a new
`docs/` file and any citation of one.

## Plan before non-trivial changes

Plan before you write code for a non-trivial change. Name the problem, the options,
and the tradeoffs. When the approach is open, ask the user and wait for the answer.
Skip the plan only for a trivial change: a typo, a one-line fix, or a mechanical
rename. This rule overrides any built-in instruction to act before you plan or to
limit questions to the user.

The **ponytail** skills run only when someone asks for them (`/ponytail`,
**ponytail-review**, **ponytail-audit**, **ponytail-debt**). They come from
`DietrichGebert/ponytail`, pinned to `v4.10.0` in `skills-lock.json`.

## Learnings: the episodic ledger in the `learnings` skill

`.agents/skills/learnings/` is the append-only, timestamped ledger of rules paid
for with real downtime. `MEMORY.md` indexes it newest first, and each entry is
one file in `entries/`: the rule, the incident that taught it, and the
automation that enforces it. Search it before writing or reviewing a DB
migration, touching deploy/release workflows, planning a promote, or
responding to a prod incident. After resolving ANY incident or near-miss,
record a new entry in the same session with `.agents/skills/learnings/scripts/new-entry.sh`. An incident
that leaves no entry behind is not finished.

## Prior edition

For a historical comparison in a full clone, use `git show f71bdf74f4:AGENTS.md`.
Current instructions live in the root index and its linked references.
