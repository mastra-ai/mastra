---
'@mastra/core': patch
---

Keep client tool results when state signals split an assistant reply across stored messages. Preserve the earlier text and tool calls when a client returns a result before history loads or outside the recent message window.
