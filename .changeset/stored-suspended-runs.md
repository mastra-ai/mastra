---
'@mastra/core': minor
---

Added `listStoredSuspendedRuns()`, which lists the agent runs stored as suspended without needing an agent instance. A host can use it to show which threads wait on a person, whichever agent runs each thread. It reads the same stored runs as `agent.listSuspendedRuns()`, which now calls it.

```ts
import { listStoredSuspendedRuns } from '@mastra/core/agent';

const workflows = await mastra.getStorage()?.getStore('workflows');
if (workflows) {
  // Every agent's suspended runs under this resource
  const { runs } = await listStoredSuspendedRuns(workflows, { resourceId: 'project-1' });
  // Only one agent's runs
  const { runs: codeRuns } = await listStoredSuspendedRuns(workflows, { resourceId: 'project-1', agentId: 'code' });
}
```

Without `agentId`, runs of every agent are listed, and a run doesn't name its agent. To resume a run, find it with the `agentId` of the agent you resume it on.
