---
'mastra': patch
---

`mastra env restart` now waits until the restarted service is running before saying saved env vars are live, and exits with an error if the restart fails or its status can't be confirmed. `mastra deploy` also stops waiting as soon as a deploy crashes or is cancelled, instead of polling until it times out.
