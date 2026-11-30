---
'@mastra/platform-workspace': patch
---

Added `getSandboxTemplateBuildLogs()` to read a template build's log lines from an offset, with secrets masked, and exported `getSandboxTemplateBuild()` to read a build's status and failure reason. `Template().build({ rebuild: true })` builds again after a failed build; without it, a failed build stays failed until its definition changes.
