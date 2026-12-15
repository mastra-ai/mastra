---
'@mastra/core': patch
'@mastra/factory': patch
---

A channel's `formatError` can now return `null` to post nothing. Factory uses this on every channel (Slack, Discord, Teams and others): when a session keeps failing the same way (for example, a provider out of credits while side-session reports keep waking it), the error is posted once instead of on every retry. A different error is still posted, and the next run that gets an answer from its model clears the record.
