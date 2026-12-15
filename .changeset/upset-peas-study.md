---
'@mastra/factory': patch
---

Moving a Factory card to Canceled or to another phase that starts a run can now stop a durable run in another process. A delayed stop leaves the next run on the same thread alone.

Hosts without an Agent Controller can use `stopCardRuns` to stop the runs on a card. Pass your work item storage, resolve each seat's agent, and check whether the person can drive its session.

```ts
import { stopCardRuns } from '@mastra/factory';

const stop = stopCardRuns({
  storage: workItems,
  agentFor: seat => getAgentForThread(seat.threadId, seat.resourceId),
  mayStop: ({ by, seat }) => canDriveSession(by.userId, seat.sessionId),
});

await stop({ orgId, factoryProjectId, workItemId }, { userId });
```
