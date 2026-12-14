---
'@mastra/core': patch
---

Fixed Anthropic hosted tool results being applied to an older pending call when the ids differ, which rewrote signed thinking history and could make the next request fail.
