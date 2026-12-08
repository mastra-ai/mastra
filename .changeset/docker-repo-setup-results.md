---
'@mastra/docker': patch
---

Docker repository templates built with `continueOnSetupFailure` now print a `::mastra-repo-result {"repo":"widgets","step":"setup","status":"ok"}` line to the build log after each setup command, with `"status":"failed"` and the error when it fails.
