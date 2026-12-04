---
'@mastra/core': patch
---

Fixed channel runs whose plain-text answer never reached the chat thread. When a run ends with its answer as plain text instead of posting it with `reply_in_thread`, Mastra posts that text for it. This now also works when:

- the agent runs on the evented engine and its steps run on workers
- the run's reply was refused by the tool or failed to post

A run that posted its answer with the channel's `postMessage` tool into its own thread no longer gets the same answer posted a second time.
