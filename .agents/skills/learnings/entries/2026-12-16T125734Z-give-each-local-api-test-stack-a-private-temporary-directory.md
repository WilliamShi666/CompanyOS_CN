---
recorded: 2026-12-16T12:57:34Z
incident_date: 2026-12-16
---
# Give each local API test stack a private temporary directory

**Rule:** Create a private temporary directory for each local API stack and
set `TMPDIR` in its process environment before launch. Keep independent test
fixtures outside it. Verify the effective directory again after a restart.

**Trigger surface:** Running local API integration tests alongside browser,
desktop or sandbox checks. The snapshot reaper scans the process temporary
directory for old entries beginning with `kortix-`.

**Incident:** On 2026-12-16 two active desktop test fixtures disappeared
during a cleanup interval on a shared development host. The cleanup logs
recorded counts only, so they could not establish the full impact.

**Enforcement:** None yet. Add a worktree launch regression that ages a
synthetic sibling fixture and checks that the API sweep leaves it intact.
