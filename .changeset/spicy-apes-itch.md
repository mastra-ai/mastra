---
'@mastra/core': minor
---

Added multi-turn dataset items to experiments. An agent experiment can now replay a scripted conversation: each turn is sent in order on one memory thread, so the agent sees the earlier turns, and the result records the reply to every turn.

```ts
await dataset.addItem({
  input: { version: 1, turns: [{ input: 'I want to cancel my order' }, { input: 'It is 4521' }] },
  groundTruth: { version: 1, turns: ['Asks for the order number', null], final: 'Order 4521 cancelled' },
});

const { results } = await dataset.startExperiment({ targetType: 'agent', targetId: 'support-agent' });
// results[0].output → { version: 1, turns: [{ input, output: { text, toolCalls, ... } }, ...] }
```

**How it behaves**

- Items are checked against a versioned schema (`experimentTurnsInputSchema`, exported from `@mastra/core/datasets`) when they run. An invalid item fails without calling the agent and is not retried. So does an item whose turns can't share a memory thread of their own: the agent has no memory, or the request context sets an empty resource id or names a thread.
- Item tool mocks are consumed in order across the whole conversation, and `itemTimeout` covers the whole conversation.
- When a turn fails, the item fails and keeps the turns that ran: the failed turn is last, with its error and trace id. A retry replays the conversation from the first turn.
- When `itemTimeout` ends the conversation, the item keeps the turns that finished and the turn that was interrupted, with its trace id.
- Deleting the experiment deletes the trace of every turn, including the turn that failed or was interrupted.
- Scorers don't score multi-turn items yet: each configured scorer reports that it skipped the item, and the run is still recorded.
- Only agent targets replay conversations for now. Agent-controller targets refuse them, and other targets receive the input unchanged.
