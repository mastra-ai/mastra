---
'@mastra/core': patch
---

Fixed evented workflow traces that split when a run starts in one process and workers in other processes execute it. The step and agent spans now nest under the workflow run span of the run, so the run shows as one trace. This also applies to a run that is resumed, restarted or time traveled from another process.

Update `@mastra/observability` and your exporter packages together with `@mastra/core`. Older versions of some exporters, such as LangSmith, Braintrust and PostHog, drop the step spans of these runs.
