---
'@mastra/core': patch
---

Durable and evented agents now build a run's message history the same way regular agents do:

- **Message ids** come from the id generator set with `mastra.setIdGenerator()`. Previously durable runs saved messages under random ids.
- **`filterIncompleteToolCalls: false`** in the memory options keeps unfinished tool calls in the model's context. Previously durable runs always dropped them.
