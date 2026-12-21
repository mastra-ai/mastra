---
'@mastra/core': patch
---

Fixed two problems with evented agent runs stored in workflow storage version 2 that fail in a worker process.

- A message sent to the run while its failing step ran now starts the thread's next turn. Before, the run kept the thread's messages, so the message waited until the user sent another one.
- The model step span of the failed iteration now ends with an error. Before, it stayed open in traces.
