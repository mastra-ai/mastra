---
'@mastra/telegram': patch
'@mastra/slack': patch
'@mastra/teams': patch
---

Fixed a disconnected Telegram, Slack, or Microsoft Teams bot that came back when another channel was connected to the same agent. The fix needs `@mastra/core` 1.92 or later.
