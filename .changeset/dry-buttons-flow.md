---
'@mastra/core': patch
---

Durable and evented agents now run output processors where a chunk is produced, so most chunks on a run's stream are final when they are published. The exceptions are listed below: `step-finish`, the chunks of a run whose call passed its own `outputProcessors`, and background task results that arrive after their run ended. These still go out unprocessed for the reader.

**What changes for output processors**

- The error of a tool call that never ran (an unknown tool or arguments that could not be parsed), what a tool writes, approval prompts, data that `processInputStep`, `processLLMRequest`, `processToolResult` and `processOutputStep` write, and the goal's feedback signal now run through output processors in the process that produces them, with that process's processor state. Before, the process that started the run ran them when it read the stream. Errors of tools that ran were already processed where they ran.
- The result or error a background task reports when it finishes, and the tool call it re-sends, now run through output processors in the process that dispatched the task, unless the run is known to have ended there or in storage. A parked run, and one whose snapshot policy stores no status, count as live. A task that finishes after its run ended still publishes them unprocessed. When an output processor fails on a background result, the stream reports a tool error for the call instead of the result, and the result is still saved. Saving the result and `onTaskComplete` do not wait for output processors; the run waits for the processed result, up to 30 seconds, before the step after the background check and before `finish`, when that step runs in the process that dispatched the task. A result still being processed when that wait before `finish` runs out is reported as a tool error for the call, and the result is still saved.
- Signal parts (user messages and feedback signals sent to a running agent) no longer reach output processors, as on regular agents. The same goes for tripwires, the suspension prompt, `tool-call-resumed`, `background-task-started`, the thread title, and the status chunks of goals, completion checks and background checks.
- A processor can rewrite the error that ends a failed step, but can no longer drop it or turn it into a tripwire.
- `step-finish` is unchanged and is never processed in a worker, including the `step-finish` of a failed step: the process that started the run runs output processors over every `step-finish` when it reads the stream.
- When a worker cannot rebuild the output processors of an agent that has them, the step and the run now fail with `DurableProcessorRebuildError`. Before, a worker with a model list could run the step without output processors. An agent with memory counts as having output processors here, because memory's message history is one.

**Fixed**

- For an agent with output processors of its own, a call that passed its own `outputProcessors` had a worker in another process run the agent's processors instead, so the caller's processors never saw that output. A worker that does not hold the call's `outputProcessors`, or those a resume passed, now runs no output processors for the run, including `processOutputResult` when it finishes the run. It leaves its chunks unmarked, and the caller's processors run over them when the caller reads the stream. The structuring model's chunks at the end of a run still bypass the caller's processors.
