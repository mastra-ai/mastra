---
'@mastra/core': patch
---

Durable agents now prepare a run faster: the dynamic `model`, `instructions`, `workspace` and `memory` functions run at the same time, then the `inputProcessors`, `outputProcessors` and `errorProcessors` functions. One of these functions must not rely on another having run first, or on a request context key that another one writes. Set such keys before you call the agent.

```ts
// Before: the workspace function relied on a key the instructions function wrote
const agent = new Agent({
  instructions: async ({ requestContext }) => {
    requestContext.set('tenant', await lookupTenant());
    return 'You are a helpful assistant.';
  },
  workspace: ({ requestContext }) => workspaces[requestContext.get('tenant')],
  // ...
});

// After: set the key before the call
requestContext.set('tenant', await lookupTenant());
await durableAgent.stream('Hello', { requestContext });
```

A `workspace` function with its filesystem and sandbox resolvers, a `memory` function or an `instructions` function can now run even when the model fails to resolve. No thread is created in that case.
