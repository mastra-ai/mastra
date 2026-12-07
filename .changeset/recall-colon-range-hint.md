---
"@mastra/memory": patch
---

Fixed the recall tool's range hint for message IDs that contain colons. When a range cursor is built from such IDs, the hint now shows the full range instead of suggesting a start or end ID that does not exist. Search results also show the full range instead of cutting it at the first colon.
