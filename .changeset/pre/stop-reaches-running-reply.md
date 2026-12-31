---
'@mastra/core': patch
---

Fixed stopping a thread sometimes cancelling a turn that had only just started, while the reply on another server kept running and the stop was reported as done. The stop now goes to the running reply, and fails if storage can't tell which run that is.
