---
'@mastra/core': patch
---

Fixed resuming a suspended durable or evented agent run in a different process when the resume passes only some request context values. The agent is now rebuilt with the values the run started with (for example `tenant`) filling in anything the caller didn't pass, so dynamic instructions, models, and tools no longer fail with missing values. Values passed to the resume still take priority.
