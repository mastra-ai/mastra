---
'@mastra/core': patch
---

Fixed durable agents logging a user stop or abort as an error. Stopping a durable run now keeps its clean `abort` outcome without an error-level stream log or a generation-failure report, while a run-level total timeout and genuine provider failures still surface as errors.

Fixes #30918.
