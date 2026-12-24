---
'@mastra/core': patch
---

Fixed `ToolSearchProcessor` failing with `ToolNotFoundError` on evented agents when a tool call ran in a different worker process than the model step that made it. `search_tools`, `load_tool` and the tools they load now work across workers, with both `storage: 'context'` and `storage: 'in-memory'`.
