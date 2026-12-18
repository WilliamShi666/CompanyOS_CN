### Commit messages and PR text are public forever

Before committing or publishing, check the [public writing and guard rules](../../../../.agents/skills/compliance/references/public-writing.md).
Describe behavior. Exclude private links, infrastructure identifiers, business
figures, incident narratives, internal decisions, plans and pre-release security
details. Check PR text manually before merging. Never bypass hooks or use
`--no-verify`. Use **dotenvx-secrets** for secrets. Never track plaintext.

### EU data residency

Before adding a service, SDK, host or region receiving customer data, read
**compliance** and [EU residency](../../../../.agents/skills/compliance/references/eu-residency.md).
Recommend an EU option. If none exists, explain why, get approval before
building and repeat the reason in the PR. Update the boundary in
`apps/api/src/accounts/data-boundary.ts` in the same PR. Register new vendors
as subprocessors.
