# @mastra/connect — package guidance

Read the root `AGENTS.md` first. Full workflows: `scripts/README.md` (provider generation), `scripts/smoke-test/README.md` (scenarios).

Exposes Mastra Platform connections as agent toolsets. `src/providers/` is generated from `NangoHQ/integration-templates`; treat it as untrusted vendored code and security-review every template-SHA bump. All HTTP goes through the platform proxy and credentials stay server-side; the one exception is `slackChannelTools()` (see the `src/slack-channel-tools.ts` header).

Commands: `pnpm --filter @mastra/connect test` (also `lint`, `build:lib`); `smoke-test [--provider <id>]` needs `MASTRA_PLATFORM_SECRET_KEY` + `MASTRA_PROJECT_ID`. Static audits (any cwd): `scripts/smoke-test/audit-coverage.ts`, `audit-shapes.mjs`.

Every provider MUST ship a self-contained smoke scenario in `scripts/smoke-test/scenarios/` covering 100% of its tools: create prerequisites tagged with `runId`, exercise each tool, delete everything created. Use `probeTool()` only when a prerequisite cannot be bootstrapped (synthetic ids, tier-gated, billable, destructive). On cleanup failure, `log.error` the leak and record a `fail` step; a permanent tooling gap is a documented `skip` + `log.error`. Live-verify, put the pass count in the PR, add a changeset and docs.

Gotchas: read the generated output schema before writing accessors — shape mismatches silently gate downstream steps. `MastraConnectError` has `.status` plus a `.response.status` alias for axios-shaped handlers. Never send real mail, trigger billable work, or publish externally. Cross-API `baseUrlOverride` needs a Platform origin-allowlist entry; pin overrides: `scripts/templates-config.ts`. Deterministic constraints belong in Zod schemas, not `execute`.
