---
'@mastra/core': patch
---

Fixed `ToolSearchProcessor` so `search_tools` finds camelCase and PascalCase tool IDs by their words. For example, the query `pull requests` now matches a tool with the ID `listPullRequests`, even when its description does not repeat those words.
