---
---

Refresh dependencies for security fixes. The root lockfile moves websocket-driver from 0.8.2 to 0.8.3 on the firebase-admin path, and three private lockfiles (scripts/gh-issue-triage, template-knowledge-support-agent and template-workflow-approvals-resend) move cross-spawn from 7.1.0 to 7.1.2, all within the ranges their parents already declare.

A second pass raises the existing security overrides for undici (8.14.1, and 7.30.4 for qdrant), hono (4.13.23), @hono/node-server (2.1.11), axios (1.21.0), qs (6.16.2), minimatch (11.0.10) and adds express-rate-limit 8.7.5, then refreshes the root, template, example and e2e lockfiles. The GenUI data explorer template moves CopilotKit from 1.79.1 to 1.83.0. The Agent Feature Flags template raises its scoped readdir-glob > minimatch override from 11.0.9 to 11.0.10. No published package changes, so no release is needed.

A 2026-12-11 pass raises the existing overrides again for Aikido findings: axios 1.22.0, minimatch 11.0.12 and glob 14.0.9 (same approved 11.x/14.x lines), and js-yaml 3.15.3 / 4.3.3 (new root floors, and the gh-issue-triage override). The root, e2e, example, observability example, mcp integration-test, template and gh-issue-triage lockfiles follow. The customer refund template's client demo UI moves its direct hono pin from 4.13.18 to 4.13.23.
