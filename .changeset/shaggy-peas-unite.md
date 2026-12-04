---
'@mastra/core': patch
---

Fixed channel runs whose plain-text answer never reached the chat thread. When a run ends with its answer as plain text instead of posting it with `reply_in_thread`, Mastra posts that text for it. This now also works when:

- the agent runs on the evented engine and its steps run on workers
- the run posted a short progress note before doing more work
- the run's reply was refused by the tool or failed to post

Text written after a reply that was the run's last action is still treated as a sign-off and not posted, and so is an ending that repeats a reply already in the thread.
