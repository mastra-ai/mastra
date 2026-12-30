---
'@mastra/core': minor
---

Added `approvalHold` to channel adapters, so a thread waiting on a tool approval doesn't go silent. The person who asked can move on by writing again, which declines their pending approval and answers the new message. Anyone else is told privately who the run is waiting on, until the hold runs out; after that, their message declines the approval and gets answered.

```ts
channels: { adapters: { slack: { adapter, approvalHold: { ms: 120_000 } } } }
```
