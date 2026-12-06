---
'@mastra/platform': minor
'@mastra/factory': patch
'@mastra/core': patch
---

PlatformAgent now runs thread methods on Mastra Platform, so every client on a thread sees the same runs. `subscribeToThread`, `sendMessage`, `queueMessage`, signals, thread aborts, objectives and tool approvals go to the Platform instead of running in your process. You can now pass `requireToolApproval`: the run pauses on the Platform until you call `approveToolCall` or `declineToolCall`.

```ts
const agent = await platform.getAgent('agent_123');
const sub = await agent.subscribeToThread({ resourceId: 'user-1', threadId: 'thread-1' });
await agent.sendMessage('Where is my invoice?', { resourceId: 'user-1', threadId: 'thread-1' }).accepted;
```
