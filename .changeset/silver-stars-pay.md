---
'@mastra/core': patch
---

Fixed tool approval cards in channel threads accepting a click from any user after a restart. The user whose message led to the approval is now recovered from the thread's stored messages, ignoring thread history imported on the first mention, and only that user may answer it unless `toolApprovers` is `'anyone'`. An approval with no identifiable requester, such as one from a scheduled run, can still be answered by anyone in the thread.
