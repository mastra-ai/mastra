---
'@mastra/platform-workspace': patch
---

Added `Template.getBuildStatus(build, { logsOffset })`, matching E2B's. It reads a template build's status and failure reason, and with `logsOffset` its log lines from that entry on, with secrets masked. `Template().build({ rebuild: true })` builds again after a failed build; without it, a failed build stays failed until its definition changes. Factory environment build reads on Platform sandboxes now return the build's log too when asked.
