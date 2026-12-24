---
'@mastra/core': patch
---

Fixed messages that arrive on a memory thread while a reply is being finished.

- A `stream()` or `generate()` call that arrives while the previous reply is being saved now waits for it. Before, it started at once and the model didn't see that reply.
- A message sent while `structuredOutput` with `useAgent: true` is making the object is now answered and saved. Before, it was reported as delivered and then lost.
