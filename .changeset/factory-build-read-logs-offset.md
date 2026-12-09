---
'@mastra/core': patch
---

Factory sandbox build reads now take an optional `logsOffset`, like E2B's `getBuildStatus`. `builds.get(ctx, settings, buildId, { logsOffset })` returns one page of the build's log from that line on, like E2B (read the next page at `logsOffset + logs.length`); without it, providers read only the status and error, so polling a build stays cheap. A failed build can also report `failedStep`, the build step that failed.
