---
'@mastra/inngest': patch
---

Fixed Inngest workflow resume erasing the saved result of a finished run. `resume()` and `resumeAsync()` now reject runs that are not suspended with `WORKFLOW_RUN_NOT_SUSPENDED`, matching core workflows, instead of resetting the run to running and starting it again. On storage adapters that support guarded snapshot writes, when two resumes race for the same suspended run only one continues it; the caller whose guarded write loses rejects with `WORKFLOW_RESUME_ALREADY_CLAIMED`, and a caller that loads the run after it was claimed rejects with `WORKFLOW_RUN_NOT_SUSPENDED`. Fixes [#31595](https://github.com/mastra-ai/mastra/issues/31595).
