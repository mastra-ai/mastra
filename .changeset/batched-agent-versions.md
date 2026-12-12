---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added a batched latest-version read to versioned storage: `getLatestVersions()` reads many entities' latest versions in one call, and `listResolvedLatest()` lists entities resolved with their latest version, so a list has one seam to batch through instead of a version read per entity. `listResolved()` reads its active versions, its draft versions and its latest-version fallback through it as well.

The PostgreSQL and LibSQL agent stores answer `getLatestVersions()` with one query and the in-memory agent store with a single pass over the versions it holds; every other adapter, and every other domain, inherits the default, which still reads one version per entity. Only the agent and skill domains override the existing `getVersions()`, so a prompt-block list on those stores resolves one block per read, and a caller that needs a bounded read should check the adapter it runs on.
