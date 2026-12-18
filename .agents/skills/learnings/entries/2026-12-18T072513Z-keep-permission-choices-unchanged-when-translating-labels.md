---
recorded: 2026-12-18T07:25:13Z
incident_date: 2026-12-18
---
# Keep permission choices unchanged when translating labels

**Rule:** Translate the label of a permission option and preserve its choice identifier in every locale.

**Trigger surface:** Shared UI catalog translation and the Allow, Ask and Block control.

**Incident:** During local release verification on 2026-12-18, choosing Block in Chinese passed a translated string to the agent rule mapper. It mapped to the default instead of deny. The issue was caught before delivery.

**Enforcement:** The regression test in `packages/ui/src/i18n/ui-catalog/localize-ui-catalog.test.ts` verifies both choice and value with a translated label.
