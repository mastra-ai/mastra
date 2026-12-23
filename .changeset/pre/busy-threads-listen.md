---
'@mastra/core': patch
---

Fixed `sendSignal` and `sendMessage` with `ifIdle: { behavior: 'persist' }` or `'discard'` treating a thread as idle when its run is on another server. The message now reaches that run, and `accepted` resolves to `deliver` with its `runId`. This applies to [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage). Fixes [#31495](https://github.com/mastra-ai/mastra/issues/31495).
