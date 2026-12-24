---
'@mastra/core': minor
---

Mastra telemetry now runs through one shared module in `@mastra/core/telemetry`. The CLI, Mastra servers, Studio, Mastra Code, and Factory use the same PostHog client, the same anonymous install ID, and the same opt-out. See [Telemetry: what Mastra tracks and why](https://mastra.ai/docs/telemetry) for every event and property.

**Opting out**

- `DO_NOT_TRACK` turns telemetry off with any value except empty, `0`, or `false`.
- `MASTRA_TELEMETRY_DISABLED` turns it off with `1`, `true`, `yes`, or `on`, and back on with `0` or `false`.
- `mastra telemetry disable` saves the choice in `~/.mastra/telemetry.json`, so every Mastra tool run by your user on that machine honors it. Environment variables override the saved choice. If a settings or install ID file exists but can't be read, telemetry stays off.

When telemetry is off, nothing is sent and no install ID file is created.

**What's collected now compared with before**

- One anonymous install ID, `mastra-<uuid>` in `~/.mastra/analytics.json`, replaces the separate IDs each tool kept. It's never derived from your hostname.
- `machine_id` (a hash of your hostname) is no longer sent.
- `project_id2` is no longer derived from your Git remote. It's only sent when `MASTRA_PROJECT_ID` is a UUID.
- Every event now includes `platform_org_id`, `platform_project_id`, and `platform_hosted` when known, so self-hosted and Mastra platform usage can be told apart. The organization and project IDs identify a Mastra platform account, so events that carry them aren't anonymous. GeoIP lookup is off, and events don't create PostHog person profiles.
- Set `MASTRA_TELEMETRY_DEBUG=1` to print each event name and whether it was sent.

For integrators, `@mastra/core/telemetry` exports `captureProductEvent`, `getTelemetrySetting`, `setTelemetryEnabled`, `isProductFeatureEnabled`, `flushTelemetry`, and `shutdownTelemetry`. The browser-safe parsers are available from `@mastra/core/telemetry/opt-out`.
