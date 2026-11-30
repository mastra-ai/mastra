---
'mastra': patch
---

`mastra api factory boards <project-id>` now lists `agents`, the agents a board phase may name, and the `agentId` of each working phase.

`mastra api factory work-item list --schema` describes its response as a list in `workItems` again. A Factory list response no longer stops counting as a list when it gains optional fields.
