---
'@mastra/core': minor
'@mastra/pg': minor
---

Added a batched latest-version read to versioned storage: `getLatestVersions()` reads many entities' latest versions in one call, and `listResolvedLatest()` lists entities resolved with their latest version, keeping the row filter and the version each row resolves with separate. The PostgreSQL agent store answers `getLatestVersions()` with one query; other adapters and domains, the in-memory and SQLite stores included, inherit the default, which reads one version per entity.
