# Upstream release environments

Historical reference for upstream Kortix. For this project, follow the
[repository rules](../../../../AGENTS.md#repository-and-remotes), including PR requirements.

## Release topology — dev, staging, prod

- **`dev` = dev trunk.** It is the repo default branch and deploys to
  `dev.kortix.com` / `dev-api.kortix.com`. Direct pushes are allowed; breaking or
  incomplete development can live here while it is being shaken out.
- **`staging` = release-candidate branch.** Nothing should land on staging unless
  it is intended to be production-ready. Promote to Production merges the
  `dev` HEAD into staging itself (the PR runs no check), deploys it, and opens
  the release PR whose release suite is the one gate. Staging is the deploy
  target that suite runs against, not a test stage. Staging
  deploys to `staging.kortix.com` / `staging-api.kortix.com` and must use the
  staging data plane, not dev or prod. The full promote-and-gate flow, the
  fix-forward loop, and the prod release steps live in the **kortix-release**
  skill — that is the one place this is written out in full.
- Staging deploys must apply pending DB migrations against `STAGING_DATABASE_URL`
  before the staging ECS Fargate rollout. If that secret is missing or points at
  dev/prod, treat the deploy as broken; staging must never fall back to dev,
  KE2E, or prod DBs.
- **`prod` = production.** Production moves only through **Promote to Production**,
  which uses `staging` as the source, opens a reviewed release PR into `prod`,
  publishes the release artifacts, and rolls production after merge.
- If a staging runtime check points at `dev.kortix.com` or
  `dev-api.kortix.com`, treat that as a broken staging setup, not a passing
  staging gate.
