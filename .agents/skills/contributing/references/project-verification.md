## Testing philosophy

- During development run T0 for affected packages, named tests or flows and
  the real changed surface. Never run a full suite or a whole package's tests.
  Run each suite once per tree. The full gate runs on the release PR into `prod`.
- Read [verification rules](../../../../.agents/skills/testing/references/verification.md)
  for test selection, failures and required evidence. Verify each exposed
  surface independently, including changed defaults and alternate paths.
  A docs-only change no test reads needs no suite.
- For test infrastructure, CI or flow changes, read **testing**,
  [test commands and contracts](../../../../.agents/skills/testing/references/runner.md)
  and [the test guide](../../../../tests/README.md). Keep the existing test system.
- For browser work use **agent-browser** and [worktree sessions](../../../../.agents/skills/agent-browser/references/worktree.md).
  Check requests and visible results. Record the local demo for the PR.

### Authenticating to the live API

Use [local stack and authentication](../../../../.agents/skills/testing/references/local-stack.md)
for service setup, sandbox routing, encrypted environment files and local JWTs.
Use the worktree's assigned ports when working outside the primary checkout.
