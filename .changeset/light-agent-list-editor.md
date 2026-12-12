---
'@mastra/editor': minor
---

Added `editor.agent.listSummaries()`: the stored agents a list reports — id, name, description and metadata — without building one. The stored rows are read in one call and their latest versions in one more (`getLatestVersions()`), no agent is read by id, and nothing resolves prompt blocks, skills or instructions.

Each row resolves with the version the full list shows for it, its latest one, so a list and a detail view do not disagree about an author's unpublished edit, and every row is reported whatever its status, so a caller filters the rows it may see rather than asking for a status that hides the rest.
