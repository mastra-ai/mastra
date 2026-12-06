---
'@mastra/core': patch
---

Fixed a run that was aborted during a sub-agent delegation ending as a tripwire instead of aborted. The run now ends before the next step starts, so input processors (such as Observational Memory) no longer prepare a stopped run, and the stream ends with an `abort` chunk and `finishReason: 'aborted'`, like any other aborted run.

When an input processor stops a step because the run was aborted, its message is now on the `abort` chunk as `payload.reason` (for example `Agent execution was aborted: Thread run … lost its lease before publishing a terminal event`). Read it there instead of from `result.tripwire.reason`, which is no longer set for these runs.

`onDelegationComplete` now reports a sub-agent that was aborted (`result.finishReason: 'aborted'`) with `success: false`, so hooks no longer treat a cancelled delegation as completed.
