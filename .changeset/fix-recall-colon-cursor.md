---
"@mastra/memory": patch
---

Fixed the recall tool rejecting message IDs that contain colons, such as channel thread-history messages, as if they were ranges.
