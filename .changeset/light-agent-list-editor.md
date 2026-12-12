---
'@mastra/editor': minor
---

Added `editor.agent.listSummaries()`: the stored agents a list reports, without building one. The stored rows and their latest versions are read through the store's batched calls — one query each on the PostgreSQL and LibSQL agent stores, a single pass in the in-memory store, and one read per row on an adapter with no override — and the skills and prompt blocks the whole list shares come from the stores' own list resolution. No agent is read by id and none is built, so its tools, workflows, memory and model list cost nothing.

Each row resolves with its latest version, the version an agent runs; every row is reported whatever its status, so a caller filters the rows it may see rather than asking for a status that hides the rest; and a row that has an unpublished edit says so. The instruction builder also takes an optional `resolvePromptBlock`, so a caller that has already read the prompt blocks a list needs renders its instructions without reading any again.
