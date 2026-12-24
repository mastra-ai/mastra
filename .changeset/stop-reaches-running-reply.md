---
'@mastra/core': patch
---

Fixed stopping a thread sometimes cancelling a turn that was about to wait for the running reply, while the reply kept running and the stop was reported as done. The stop now goes to the reply.
