---
'@mastra/core': patch
---

Fixed durable agent runs that continue in a process that didn't start them, for example on another evented worker or after recovery:

- `stopWhen`, `prepareStep`, `requireToolApproval`, and `onIterationComplete` set in the agent's `defaultOptions` now apply on every process. Before, steps on another process stopped only at `maxSteps`, skipped `prepareStep` and `onIterationComplete`, and required approval for every tool call.
- `inputProcessors` passed to `stream()` or `generate()` now replace the agent's own input processors, as they do on non-durable agents. Before, durable runs ignored them. Steps on another process run memory and other built-in input processors but neither the call's nor the agent's own.
- A processor workflow passed to the call can now send signals with `sendSignal` while a tool runs. Before, those signals were dropped.
