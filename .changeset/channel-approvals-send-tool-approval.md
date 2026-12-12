---
'@mastra/core': minor
---

Channel tool approval cards work again for everyone in the channel, on any server.

**Anyone can answer by default.** This is a breaking change: `toolApprovers` used to default to `'requester'`, so with the option unset only the person who asked could answer a card. Now anyone in the channel who can see an approval card can approve or deny it, as before `toolApprovers` existed. To keep the old behavior, set it explicitly:

```ts
new AgentChannels({
  adapters: {
    slack: { adapter, toolApprovers: 'requester' },
  },
});
```

In `'requester'` mode, a card whose requester isn't recorded (for example, from a scheduled run) can still be answered by anyone. When part of the request that led to the call names no author, nobody in a shared channel can answer it; in a direct message, its one person can. For other rules, check who responded in `handlers.onAction` before calling the default handler.

**Clicks on another server.** Approve and Deny now answer through `agent.sendToolApproval()`, which finds the run waiting on the tool call from any server. Before, a server that didn't post the card searched the thread's saved messages for it, and on storage that never updates a saved message the click did nothing.

**Hidden tool calls.** With `toolDisplay: 'hidden'`, an approved card now ends on what happened to its call instead of staying on "Approved": `✓` when it completed, and "It didn't complete" when it failed or its tool was no longer available.
