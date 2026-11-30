---
'@mastra/client-js': minor
---

Added `factory.runState(workItemId)` to read what a card's board run records it doing: its phase, state (`running`, `needs_attention`, …), probes, failed attempts, last outcome and why it needs attention. Boards on the default engine answer `{}`.

```ts
const { runState } = await client.getFactory('fp-1').runState(card.id);
if (runState?.state === 'needs_attention') console.log(runState.reason);
```
