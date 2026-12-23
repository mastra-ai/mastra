---
'@mastra/core': patch
'@mastra/mcp': patch
---

Trimming trailing slashes from skill paths, MCP skill roots and identity discovery URLs now runs in linear time. Very long runs of slashes could previously make these lookups slow.
