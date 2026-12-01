---
'@mastra/core': patch
'@mastra/libsql': patch
---

Knowledge storage adapters can report `serializedWriteTransactions` in `getCapabilities()` when their transactions run one at a time and `lockPages` holds nothing. LibSQL and the in-memory store report it. On those stores an importer flush reads its rows once instead of reading them again after locking, unless it read notes, and skips the second read of the binding's target page. A LibSQL rerun of 40 pages already in place takes 23 statements by parent and 24 by path, down from 27 and 29.
