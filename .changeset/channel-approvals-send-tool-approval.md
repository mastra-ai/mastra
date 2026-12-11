---
'@mastra/core': minor
---

Channel tool approval cards work again for everyone in the channel, on any server.

**Anyone can answer by default.** Anyone in the channel who can see an approval card can approve or deny it, as before `toolApprovers` existed. To let only the person who asked respond, set `toolApprovers: 'requester'`. For other rules, check the clicker in `handlers.onAction` before calling the default handler.

**Clicks on another server.** Approve and Deny now answer through `agent.sendToolApproval()`, which finds the run waiting on the tool call from any server. Before, a server that didn't post the card searched the thread's saved messages for it, and on storage that never updates a saved message the click did nothing.

**Hidden tool calls.** With `toolDisplay: 'hidden'`, an approved card now ends on what happened to its call instead of staying on "Approved": `✓` when it completed, and "It didn't complete" when it failed or its tool was no longer available.
