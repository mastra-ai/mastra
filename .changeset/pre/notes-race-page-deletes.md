---
'@mastra/pg': patch
---

Fixed a race where a Knowledge note could be saved on a page or scope that was being deleted, leaving a saved note nobody could see. Adding, restamping, restoring and batch-adding notes now lock the page and stamp scopes they attach to, and check them again once the lock is held. When the delete wins, adding, restamping and batch-adding a note fail with `KnowledgeNotFoundError` instead of being saved, and restoring a note fails when its page or a stamp scope is a retired scope. A note that commits first is seen by the delete, so a scope that still has notes is never deleted from under them. Batch page deletes now lock the pages they delete. Concurrent notes on the same page still don't wait for each other.

One exception is unchanged: a removed note on an ordinary page that has since been deleted can still be restored. It comes back hidden with that page, like the page's other notes, because deleting a page keeps its notes.
