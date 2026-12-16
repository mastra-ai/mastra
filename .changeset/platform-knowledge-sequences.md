---
'@mastra/platform': patch
---

`PlatformKnowledge` now supports Knowledge sequences. Agents connected through it can create sequence pages and append, edit, remove and read sequence items. Sequence reads go to the Knowledge service. Sequence page creation and item writes go as one service operation each, and the service runs them in its own transaction. Raw sequence writes and locks are never sent. Against a service that doesn't offer sequence operations yet, reads list no items as before, and writes are refused as unsupported.
