---
'@mastra/core': patch
---

Fixed chat replies from evented agents when a run's steps run on more than one server, for example during a deploy or with several replicas. The `reply_in_thread` tool no longer fails with "Tool not found" on a server that did not run the model step, and each reply now lands in the thread exactly once: the server that runs the tool posts it, and a streamed preview left by another server is removed. A failed reply no longer leaves half-written text in the thread.
