---
'@mastra/inngest': patch
---

Inngest durable agents now reject function `hooks` passed to `resume()`, the same way `stream()` does, because a process that continues the run can't get them. Set them in the agent's `defaultOptions` instead:

```ts
// Before
await durableAgent.resume(runId, resumeData, { hooks: { beforeToolCall } })

// After
const agent = new Agent({
  // ...
  defaultOptions: { hooks: { beforeToolCall } },
})
const durableAgent = createInngestAgent({ agent, inngest })

await durableAgent.resume(runId, resumeData)
```
