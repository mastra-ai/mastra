---
'@mastra/core': patch
---

Fixed missing workflow traces for evented workflows started with `run.startAsync()` or by a schedule. These runs now record a workflow run span with their step and agent spans nested under it, so the whole run shows as one trace in Studio and in exporters such as Langfuse and LangSmith.
