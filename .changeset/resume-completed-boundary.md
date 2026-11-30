---
'@mastra/core': patch
---

Fixed workflows re-running a step that had already successfully resumed inside a parallel or conditional entry. Resuming such a step returned the block's result straight out of the entry handler, so the block never stored the checkpoint that marks it finished. A process that died before the next entry started then left a checkpoint where the block still looked in-flight, and restarting the run replayed it — picking a branch again, or re-running the parallel arms that had already completed. Both resume paths now fall through to the same completion tail as every other entry, and a resume with no `resumeData` (e.g. `run.resume({ step })`) records the resumed step's start, so its completion checkpoint is stored too. Payload-free resumes also keep and restore the step's original suspend data across a crash, and a nested workflow that hands back without resume data still publishes its parent block's completion. Fresh-step, foreach and nested re-entry behavior are unchanged.

Fixes #31873.
