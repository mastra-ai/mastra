---
'@mastra/code-sdk': patch
'mastracode': patch
---

Mastra Code analytics now uses the shared `@mastra/core` client and anonymous install ID stored in `~/.mastra/analytics.json` instead of a separate ID file and PostHog client. Event names are unchanged, `machineId` is no longer sent, `MASTRA_TELEMETRY_DEBUG` is supported (with `MASTRACODE_ANALYTICS_DEBUG` as an alias), and `MASTRA_TELEMETRY_DISABLED=on` is no longer accepted as an opt-out.
