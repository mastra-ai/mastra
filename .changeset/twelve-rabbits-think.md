---
'mastra': patch
---

`mastra api factory boards <project-id>` now lists `agents`, the agents a board phase may name, and the `agentId` of each working phase. Its `--schema` output describes the response as a single object, since it carries more than the list of boards.
