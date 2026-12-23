---
'@mastra/core': minor
---

BREAKING: Durable agents now reject options passed to `stream()`, `generate()`, or `resume()` that a process continuing the run can't get. A durable run can continue on another evented or Inngest worker, after recovery, or on another server, and that process has only the agent's configuration. Before, these options silently stopped applying there.

These options now throw `AGENT_DURABLE_UNCARRIED_OPTIONS` before the run starts: `stopWhen`, `prepareStep`, `onIterationComplete`, a function `requireToolApproval`, the functions in `hooks`, `delegation`, and `transform`, non-empty `inputProcessors`, `outputProcessors`, and `errorProcessors`, `mcp`, and `isTaskComplete` scorers or an `onComplete` the agent's `defaultOptions` don't set. Move them to the agent's `defaultOptions`, which apply in whichever process runs the step, and read per-call values from `requestContext`:

```ts
// Before
await agent.stream(prompt, { stopWhen: stepCountIs(limit) })

// After
const agent = new Agent({
  // ...
  durable: { executionEngine: 'evented' },
  defaultOptions: ({ requestContext }) => ({
    stopWhen: stepCountIs((requestContext.get('stepLimit') as number) ?? 5),
  }),
})

const requestContext = new RequestContext()
requestContext.set('stepLimit', limit)
await agent.stream(prompt, { requestContext })
```

`stream()` and `generate()` still accept a value that's the same one the agent's `defaultOptions` set.

`onStepFinish`, `onFinish`, `onError`, `onSuspended`, `onAbort`, and `memory.onTitleGenerated` still work when passed to the call, but only while the calling process runs. Durable agents log a warning the first time they get each one. Use `runHooks` or the agent's `defaultOptions` to report from whichever process runs the step. Plain agents are unchanged.

Workflow steps that run a durable agent no longer pass it an internal `onFinish`; they read the result from the agent's output.
