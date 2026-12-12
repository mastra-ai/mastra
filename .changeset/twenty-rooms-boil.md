---
'@mastra/memory': minor
---

Added a `recallTool` export, so an integration that runs Observational Memory outside a Mastra agent can give its model the same `recall` tool an agent gets with `retrieval` on. Pass the `Memory` instance as `memory`, and the thread as `agent.threadId` and `agent.resourceId`, in the tool's execution context.

```ts
import { recallTool } from '@mastra/memory';

const recall = recallTool(undefined, { retrievalScope: 'thread', searchEnabled: false });
```
