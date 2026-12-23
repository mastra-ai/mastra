---
'@mastra/core': minor
---

Added a `dispatchAgent` channel option to choose which agent handles each channel thread. Use it to run some threads on a different agent, for example an evented agent, while the rest stay on the default agent. Inbound messages and tool approval or decline clicks go to the chosen agent. Return the same choice for a thread every time, based on state stored with the thread, so an approval resumes on an agent equivalent to the one that started the run. Return `undefined` to keep the default agent. The `ResolveDispatchAgent` and `ResolveDispatchAgentContext` types are exported from `@mastra/core/channels`.

```ts
const agent = new Agent({
  // ...
  channels: {
    adapters: { slack: createSlackAdapter() },
    // getThreadEngine reads the engine pin saved with the thread
    dispatchAgent: async ({ threadId }) => ((await getThreadEngine(threadId)) === 'evented' ? eventedAgent : undefined),
  },
});
```
