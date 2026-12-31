---
'@mastra/lance': patch
---

Fixed `saveThread` adding a second copy of a thread that was already stored. This also fixes `updateThreadResourceId`, which left the thread with its old owner.
