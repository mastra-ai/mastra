---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Timeline item links no longer go stale when two link refreshes overlap. Each timeline item now keeps a link revision that every link write checks and moves on. A refresh that resolved its links before a newer write (a page created or renamed meanwhile, or the timeline moved to another scope) no longer overwrites that newer write; it resolves again once instead. LibSQL and Postgres add the column on startup, at 0 for stored items.

Upgrade `@mastra/core`, `@mastra/libsql` and `@mastra/pg` together: a newer `@mastra/core` with an older LibSQL or Postgres store fails every timeline item link refresh.
