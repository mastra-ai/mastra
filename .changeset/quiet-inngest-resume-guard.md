---
'@mastra/inngest': patch
---

Fixed Inngest workflow resume erasing the saved result of a finished run. `resume()` and `resumeAsync()` now reject runs that are not suspended with `WORKFLOW_RUN_NOT_SUSPENDED`, matching core workflows. Previously they reset the run to running and started it again.

Concurrent resumes of one suspended run are protected only on storage adapters that support guarded snapshot writes. On those adapters, only one resume continues the run. A resume whose guarded write loses rejects with `WORKFLOW_RESUME_ALREADY_CLAIMED`. A caller that loads an already claimed run rejects with `WORKFLOW_RUN_NOT_SUSPENDED`. Fixes [#31595](https://github.com/mastra-ai/mastra/issues/31595).
