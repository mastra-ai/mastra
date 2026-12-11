---
'@mastra/core': minor
---

Fixed channel tool approval cards that anyone in a shared thread could approve or deny when Mastra couldn't tell who asked for the tool call. This happened after a restart, or on another server, when the asker's message was saved as a signal or without its provider metadata.

Mastra now finds who asked from messages saved as signals, and from the author in a signal's attributes. When it still can't tell, nobody in a shared channel can answer the card: the call stays pending, and the card shows a message in place of its buttons. In a direct message, its one person can still answer. Set `toolApprovers: 'anyone'` to let anyone answer instead.

Approve and Deny also work on a server that didn't post the card when the storage never updates a saved message. Before, those clicks did nothing; Mastra now checks the run's paused state to see whether the call still waits.

Once the call is answered somewhere else, `settleApprovalCard({ threadId, toolCallId })` updates that card to show the answer.

With `toolDisplay: 'hidden'`, an approved card now ends on what happened to its call instead of staying on "Approved": `✓` when it completed, and "It didn't complete" when it failed or its tool was no longer available.

Use `unconfirmedRequesterMessage` to tell people where else they can approve the call:

```ts
new AgentChannels({
  adapters: {
    slack: {
      adapter,
      unconfirmedRequesterMessage: "Couldn't confirm who asked. Approve it from the agent's chat on the web.",
    },
  },
});
```
