---
'@mastra/core': patch
'@mastra/inngest': patch
---

Fixed durable agents dropping parts of the agent's `defaultOptions` when a run continues in a process that didn't start it, for example on another evented or Inngest worker, or after recovery. These now apply in whichever process runs the step:

- `stopWhen`, `prepareStep`, `requireToolApproval`, and `onIterationComplete`. Before, steps on another process stopped only at `maxSteps`, skipped `prepareStep` and `onIterationComplete`, and required approval for every tool call. Inngest agents still don't call `onIterationComplete`.
- `inputProcessors`, `outputProcessors`, and `errorProcessors`. Before, durable runs used the agent's own input processors instead of those in `defaultOptions`, and left `defaultOptions` output processors to the stream that started the run.
- `transform`, `mcp`, and `memory.onTitleGenerated`.

The warning for Mastra-inherited evented execution now names only a `stopWhen` passed to the call, because one in `defaultOptions` applies on every process.
