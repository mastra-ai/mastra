---
'@mastra/core': minor
---

Added `getLatestVersions(entityIds)` to the versioned storage domain: the latest version of each entity, keyed by its id, in one call. The default issues one `getLatestVersion()` per entity; adapters backed by a database override it with a single query, which `@mastra/pg` and `@mastra/libsql` now do.

`StorageListAgentsInput` gained `resolveLatest`: a list that sets it resolves every listed agent with its latest version whatever its status, which leaves `status` to filter the rows alone. `status: 'draft'` resolves with the latest version as it did, now in one batched read rather than one per agent.
