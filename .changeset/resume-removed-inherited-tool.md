---
'@mastra/core': patch
---

Fixed resumed agent runs silently dropping a tool call when the removed tool was named `toString`, `constructor` or another built-in object property. The model now gets the usual missing-tool error.
