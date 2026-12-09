---
'@mastra/core': patch
---

Fixed tools on the evented engine reading the wrong conversation when they run on a different worker than the model step that called them. `getMessages` was missing on a worker that had no copy of the run, and returned an out-of-date copy on a worker that had run an earlier step; sub-agents could get an out-of-date prompt the same way. Tools and sub-agents now see the same conversation as on the default engine.
