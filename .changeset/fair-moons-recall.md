---
'@mastra/core': patch
---

Fixed semantic recall skipping assistant messages whose only content is a tool result. Tool calls are now indexed by tool name, arguments and result, so a message like a weather lookup can be found by semantic search. Messages that are already stored keep their current rows and are re-indexed the next time they are written.
