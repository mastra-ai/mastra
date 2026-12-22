---
'@mastra/core': patch
---

Fixed a reply being saved twice when a run is canceled while a tool is running. The text a step already saved is no longer added to memory again. ([#32124](https://github.com/mastra-ai/mastra/issues/32124))
