## Skills live in `.agents/skills/`

Read the relevant reference when its task applies. A bold skill name refers
to `.agents/skills/<name>/SKILL.md`. Before editing a module, check for local
`AGENTS.md` files along the path, even when starting at the repo root.

- For skills, runbooks or incident records, read [guide maintenance](../../../../.agents/skills/contributing/references/agent-guidance.md).
  Put runbooks in the owning skill's `references/`. Never add a root docs tree
  or cite missing paths. Add the corresponding `.claude/skills/` symlink for
  new skills. Use **ponytail** skills only on explicit request.
- Before migration work or review, deploy or release workflow changes,
  promotion planning or production incident response, search **learnings**.
  Use **migration** for schema work. After any incident or near-miss, append
  a ledger entry with [the entry script](../../../../.agents/skills/learnings/scripts/new-entry.sh) in the same session.
