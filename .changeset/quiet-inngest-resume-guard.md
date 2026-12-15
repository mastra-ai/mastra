---
'@mastra/inngest': patch
---

Fixed Inngest workflow resume erasing the saved result of a finished run. `resume()` and `resumeAsync()` now reject runs that are not suspended with `WORKFLOW_RUN_NOT_SUSPENDED`, matching core workflows. Previously they reset the run to running and started it again. A resume of a run that is still running waits briefly for it to suspend, as core does, and rejects only if it has not suspended by then.

Concurrent resumes of one suspended run are protected only on storage adapters that support guarded snapshot writes. On those adapters, only one resume continues the run. A resume whose guarded write loses rejects with `WORKFLOW_RESUME_ALREADY_CLAIMED`. A caller that loads an already claimed run, and still finds it running after the wait, rejects with `WORKFLOW_RUN_NOT_SUSPENDED`. Fixes [#31595](https://github.com/mastra-ai/mastra/issues/31595).
