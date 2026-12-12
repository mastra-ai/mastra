---
'@mastra/editor': minor
---

Added `editor.agent.listSummaries()`: the stored agents a list reports, resolved with batched storage reads — one read of the stored rows, one batched read of the versions they resolve with, and one read each of the skills and prompt blocks the whole list shares, however many agents it holds. Every stored row is reported whatever its status, so a caller filters the rows it may see rather than asking for a status that hides the rest, and each row resolves with the version a stored-agent list shows: its active one, its latest when it has none. No agent is built to report it. The instruction builder also takes an optional `resolvePromptBlock`, so a caller that has already read the prompt blocks a list needs renders its instructions without reading any again.
