---
'@mastra/core': patch
---

Fixed `sendSignal` and `sendMessage` ignoring `ifActive: { behavior: 'persist' }` and `'discard'` when the thread's turn runs on another server and the message would wake an idle thread. For durable agents that coordinate threads through memory storage, the message is now saved or dropped as on the server that runs the turn.
