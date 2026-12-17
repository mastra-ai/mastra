---
'@mastra/core': patch
---

**Durable and evented agents now tell the model about their browser.** An agent with a browser (`browser` on the agent, or a CLI browser on its workspace) was told which browser it has, and for a CLI provider the CDP URL its commands connect to, only when it ran as a regular agent. Durable and evented agents now get the same browser context, including browser state updates on a memory thread. When the workspace comes from a function, each run is told about the browser of its own workspace, even while other requests resolve other workspaces.
