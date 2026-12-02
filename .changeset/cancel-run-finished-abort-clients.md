---
'@mastra/client-js': patch
'@mastra/react': patch
---

Stopped `cancelRun()` from retrying an abort for 10 seconds when the run has already finished. The cancellation loop that backs streaming runs (`cancelExecution`) and `useChat().cancelRun()` now treat the server's terminal `reason: 'finished'` marker as the end of the retry loop, so a Stop on a finished run settles after a single abort request instead of sending roughly 100 requests over 10 seconds and rejecting with `Agent run cancellation was not acknowledged`.

This only applies when the server can read and confirm the finished run. When no confirming record is available, the existing bounded registration retry is unchanged, and older servers that never send `reason` behave exactly as before.

Fixes #31985.
