---
'@mastra/core': patch
---

Fixed evented agents dropping a message sent right after a run finished. The message was acknowledged as delivered to the finished run and never reached the model; it now starts a new run.
