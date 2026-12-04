---
'@mastra/core': patch
---

Fixed `DurableAgent.recover()` announcing a tool suspension before saving the suspended snapshot. A recovered run now publishes `tool-call-suspended` only after the snapshot is saved, the same as `stream()` and `resume()`, so a client that answers right away can resume the run.
