---
'@mastra/platform-workspace': patch
---

Added `Template.getBuildStatus(build, { logsOffset })`, matching E2B's. It reads a template build's status, failure reason and the step that failed, and with `logsOffset` its log lines from that entry on, with secrets masked. Factory environment build reads on Platform sandboxes now return the build's log too when asked. Each log line keeps its timestamp, in the same `[time] [level] message` form as E2B's.
