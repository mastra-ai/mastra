---
'mastra': patch
'create-mastra': patch
'create-factory': patch
---

CLI telemetry now uses the shared `@mastra/core` client and anonymous install ID stored in `~/.mastra/analytics.json`. Added a global `--no-telemetry` flag to `mastra`, `create-mastra`, and `create-factory`. Removed `machine_id` from CLI events and dropped the separate PostHog dependency.
