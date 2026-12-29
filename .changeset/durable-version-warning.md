---
'@mastra/core': patch
---

Fixed a false warning that the storage doesn't support `storageVersion: 2` for durable agents. Mastra now checks once the storage is connected, when it chooses the version of a run, and warns once per agent.
