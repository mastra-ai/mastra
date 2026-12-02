---
'@mastra/factory': patch
---

Added `sessionModelRoute`, the `PUT /web/config/session-model` handler with the pack set and the write injected. A host that runs sessions per request can store the selection on the thread and apply it on the next run, instead of needing a live session to switch.
