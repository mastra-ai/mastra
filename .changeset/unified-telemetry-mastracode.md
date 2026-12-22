---
'@mastra/code-sdk': patch
'mastracode': patch
---

Mastra Code analytics now uses Mastra's shared telemetry module. Event names and properties are unchanged, with these differences:

- The anonymous install ID moved from `~/.mastracode/analytics.json` to the shared `~/.mastra/analytics.json`. Your existing ID is carried over.
- `machineId` (your hostname) is no longer sent.
- Opt out with `DO_NOT_TRACK=1`, `MASTRA_TELEMETRY_DISABLED=1`, or `mastra telemetry disable`. `MASTRA_TELEMETRY_DISABLED=on` no longer opts out; use `1`, `true`, or `yes`.
- Set `MASTRA_TELEMETRY_DEBUG=1` to see each event as it's sent. `MASTRACODE_ANALYTICS_DEBUG=1` still works.

See [Telemetry: what Mastra tracks and why](https://mastra.ai/docs/telemetry) for what's sent.
