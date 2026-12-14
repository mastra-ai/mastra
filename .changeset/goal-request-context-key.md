---
'@mastra/core': minor
---

Added a public `GOAL_REQUEST_CONTEXT_KEY` export to `@mastra/core/tools`, so you can set a goal objective for one request without thread-state storage instead of hardcoding `'mastra:goal'`.

```ts
import { RequestContext } from '@mastra/core/request-context';
import { GOAL_REQUEST_CONTEXT_KEY } from '@mastra/core/tools';

const requestContext = new RequestContext();
requestContext.set(GOAL_REQUEST_CONTEXT_KEY, {
  objective: 'Fix the failing checkout test',
  status: 'active',
  runsUsed: 0,
  startedAt: Date.now(),
  updatedAt: Date.now(),
});

await agent.generate('Start on the checkout test', { requestContext, memory: { thread, resource } });
```

`writeObjective` now sets the objective on the request context even when no thread-state store is configured. Without storage the objective lasts for that request only. With storage, the request context is updated only after the write succeeds.
