---
'@mastra/slack': patch
---

Fixed a disconnected Slack app that was set up again when another channel was connected to the same agent. The fix needs `@mastra/core` 1.92 or later.
