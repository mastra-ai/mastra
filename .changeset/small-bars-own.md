---
'@mastra/core': minor
---

Added a `dispatchAgent` channel option to choose which agent handles each channel thread. Use it to run some threads on a different agent, for example an evented agent, while the rest stay on the default agent. Inbound messages and tool approval or decline clicks go to the chosen agent, so an approval resumes on the agent that started the run. Return `undefined` to keep the default agent.

```ts
const agent = new Agent({
  // ...
  channels: {
    adapters: { slack: createSlackAdapter() },
    dispatchAgent: async ({ threadId }) => ((await isEventedThread(threadId)) ? eventedAgent : undefined),
  },
});
```
