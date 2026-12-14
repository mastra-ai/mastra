---
'@mastra/server': patch
---

Fixed `POST /api/agents/:agentId/generate` cancelling the run when the client disconnects, for agents with resumable streams. The run now finishes, as it already did on `/stream`, and the client can read the answer back with `observe()` using the run ID it passed. Agents with `durable: false` still cancel on disconnect.
