---
'@mastra/core': patch
---

Fixed channel runs whose plain-text answer never reached the chat thread. When a run ends with its answer as plain text instead of posting it with `reply_in_thread`, Mastra posts that text for it. This now also works when:

- the agent runs on the evented engine and its steps run on workers
- the run posted a progress note before writing its answer
- the run's reply was refused by the tool or failed to post

An ending that only signs off or repeats a reply already in the thread is not posted, including a reply the run posted with the channel's `postMessage` tool.
