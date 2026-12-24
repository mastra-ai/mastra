---
'@mastra/server': patch
---

Fixed `POST /api/agents/:agentId/generate` cancelling the run when a client that passed its own `runId` disconnects, for agents with resumable streams. The run now finishes, as it already does on `/stream`, and the client can read the answer back with `observe()` using that run ID. A request without a `runId` still cancels its run on disconnect, since the client has no way to come back for it. Agents with `durable: false` always cancel on disconnect.
