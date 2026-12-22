---
'@internal/playground': patch
'@mastra/deployer': patch
---

Studio browser analytics now follows the server's telemetry setting. It's off when `DO_NOT_TRACK` or `MASTRA_TELEMETRY_DISABLED` is set or when you ran `mastra telemetry disable`, for `mastra dev` and self-hosted builds alike. `MASTRA_TELEMETRY_DISABLED` accepts `1`, `true`, and `yes`, as in every other Mastra tool. With an older `@mastra/core` that can't report this setting, Studio analytics stay off. See [Telemetry: what Mastra tracks and why](https://mastra.ai/docs/telemetry).
