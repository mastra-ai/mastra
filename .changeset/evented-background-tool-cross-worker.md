---
'@mastra/core': patch
---

Fixed background tools in evented agents with more than one worker. When the task finished on a worker that did not start the run, the result was never saved to the thread and the follow-up reply never ran, so the agent stopped after saying the task was running. A task that finished while the run was ending could also leave the thread showing the tool as still running. The result is now saved and the agent replies with the outcome, no matter which worker runs the task or when it finishes.

Also, when two background tasks from the same reply finished at about the same time, one could overwrite the other's result with "still running", and a provider that reused a tool-call ID could have an older task's result written onto a newer call. Each result now stays on its own task.
