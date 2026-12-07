---
'@mastra/core': patch
---

Factory sandbox build reads now take an optional `logsOffset`, like E2B's `getBuildStatus`. `builds.get(ctx, settings, buildId, { logsOffset })` returns the build's log from that line on; without it, providers read only the status and error, so polling a build stays cheap. A failed build can also report `failedStep`, the build step that failed.
