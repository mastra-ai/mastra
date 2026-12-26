---
'@mastra/core': patch
---

Fixed a false warning that the storage doesn't support `storageVersion: 2` for durable agents. Mastra now checks when the agent starts its first run, once the storage is connected.
