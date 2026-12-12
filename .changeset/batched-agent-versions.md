---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added a batched latest-version read to versioned storage: `getLatestVersions()` resolves many entities' latest versions in one call, and `listResolvedLatest()` lists entities resolved with their latest version, so a list does not cost a version read per entity. The in-memory, PostgreSQL and LibSQL agent stores answer it in one query; other adapters inherit the default read per entity.
