---
'@mastra/factory': patch
---

The environment build detail route, `GET …/environment/builds/:buildId`, takes `?logsOffset=N` and returns one page of the build's log from that line, so a client can page through or tail the log. Without it, the route returns only the status, error and `failedStep`, so polling a running build no longer reads its log.
