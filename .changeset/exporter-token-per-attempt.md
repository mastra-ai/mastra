---
'@mastra/observability': patch
---

`MastraPlatformExporter` now resolves an `accessToken` getter on every publish attempt, so a retry after a transient failure uses the host's refreshed session token instead of the one from the first attempt.
