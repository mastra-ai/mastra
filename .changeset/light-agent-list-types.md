---
'@mastra/core': patch
---

Added `EditorAgentListSummary` and `IEditorAgentNamespace.listSummaries`, which type the light agent list a server reports for `GET /agents?partial=true`: the stored fields a list, picker or sidebar reads, resolved without building each agent.
