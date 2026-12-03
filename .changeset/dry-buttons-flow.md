---
'@mastra/core': patch
---

Durable and evented agents now run output processors where each chunk is produced, so the chunks on a run's stream are final when they are published.

**What changes for output processors**

- The error of a tool call that never ran (an unknown tool or arguments that could not be parsed), what a tool writes, approval prompts, data that `processInputStep`, `processLLMRequest`, `processToolResult` and `processOutputStep` write, and the goal's feedback signal now run through output processors in the process that produces them, with that process's processor state. Before, the process that started the run ran them when it read the stream. Errors of tools that ran were already processed where they ran.
- Signal parts (user messages and feedback signals sent to a running agent) no longer reach output processors, as on regular agents. The same goes for tripwires, the suspension prompt, `tool-call-resumed`, `background-task-started`, the thread title, and the status chunks of goals, completion checks and background checks.
- A processor can rewrite the error that ends a failed step, but can no longer drop it or turn it into a tripwire.
- `step-finish` is unchanged: the process that started the run still runs output processors over it when it reads the stream.
- When a worker cannot rebuild the output processors of an agent that has them, the step and the run now fail with `DurableProcessorRebuildError`. Before, a worker with a model list could run the step without output processors.

**Fixed**

- For an agent with output processors of its own, a call that passed its own `outputProcessors` had a worker in another process run the agent's processors instead, so the caller's processors never saw that output. A worker that does not hold the call's `outputProcessors`, or those a resume passed, now runs no output processors for the run, including `processOutputResult` when it finishes the run, and the caller's processors apply to every chunk.
