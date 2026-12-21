---
'@mastra/client-js': patch
---

Cancel A2A response stream readers during generator cleanup so early consumer exits and stream parsing failures release HTTP transport resources without cancelling the remote A2A task.
