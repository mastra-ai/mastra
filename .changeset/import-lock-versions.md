---
'@mastra/core': patch
'@mastra/pg': patch
---

The experimental Knowledge storage method `lockPages` now returns the id and version of each page row it locked (the default, for stores whose transactions exclude every other writer, returns none). A store that still returns nothing keeps working: the importer reads its rows again under the lock. On PostgreSQL an importer flush that only writes pages already in place reads its rows once when the lock finds every page it read at the version it read, and the target page is read once when its chain is unchanged under the lock. A flush that creates, moves or removes a page, or reads notes, reads again under the lock as before. A PostgreSQL rerun of 5, 20 or 40 pages already in place takes 28 statements by parent and 29 by path, down from 32 and 34.
