---
'@mastra/editor': minor
---

Added `editor.agent.listSummaries()`: the stored agents a list reports, read in batches — one read of the stored rows, one batched read of their latest versions, and one read each of the skills and prompt blocks the whole list shares, however many agents it holds. Each row resolves with its latest version, the version an agent runs; every row is reported whatever its status, so a caller filters the rows it may see rather than asking for a status that hides the rest; and a row that has an unpublished edit says so. Nothing is built to report a row. The instruction builder also takes an optional `resolvePromptBlock`, so a caller that has already read the prompt blocks a list needs renders its instructions without reading any again.
