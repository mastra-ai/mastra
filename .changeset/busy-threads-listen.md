---
'@mastra/core': patch
---

Fixed `sendSignal` and `sendMessage` with `ifIdle: { behavior: 'persist' }` or `'discard'` treating a thread as idle when its turn runs on another server. For durable agents that coordinate threads through memory storage, the message now reaches the running turn, or the turn waiting for an approval, and `accepted` resolves to `deliver` with its `runId`. Fixes [#31495](https://github.com/mastra-ai/mastra/issues/31495).
