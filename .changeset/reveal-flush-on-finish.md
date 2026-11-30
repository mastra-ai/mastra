---
'@mastra/playground-ui': patch
---

Fixed a finished reply that kept typing out after the next reply had started, which made two blocks grow at once and the chat scroll jump. A reply now shows its remaining text as soon as it stops streaming.
