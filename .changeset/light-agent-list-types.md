---
'@mastra/core': minor
---

Added `EditorAgentListSummary` and `IEditorAgentNamespace.listSummaries`, which type the light agent list a server reports for `GET /agents?partial=true`: the stored fields a list, picker or sidebar reads, resolved from the stored rows and their latest versions through the store's batched calls, without building each agent.
