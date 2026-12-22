---
'@mastra/core': minor
---

Added a shared product telemetry API under `@mastra/core/telemetry` with one PostHog client, one opt-out, one anonymous install ID, common deployment tags, debug logging, feature-flag evaluation, and flush/shutdown helpers. `MASTRA_TELEMETRY_DISABLED` now accepts `1`, `true`, or `yes` across products, and a browser-safe `parseTelemetryDisabled` parser is available from `@mastra/core/telemetry/opt-out`. Telemetry no longer sends `machine_id`, no longer derives `project_id2` from the Git remote, and never throws into product code.
