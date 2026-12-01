---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Pinned Knowledge context now costs fewer store calls per agent turn. Stored pins across every `pinnedContextPriority` tier come back from one `listPinsByTier` call with their total, instead of one `listPins` call per tier plus a count. Config pins resolve every page path, across scopes, in one `getPagesAtPaths` call instead of one `getPageByPath` per pin. PostgreSQL and LibSQL answer each in one statement. Stores without the new optional methods keep the previous reads and deliver the same pins.
