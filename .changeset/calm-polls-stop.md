---
'@mastra/telegram': patch
---

Fixed a disconnected Telegram bot that started polling again when another channel was connected to the same agent. Disconnecting no longer waits for the agent to finish the message it is answering. Both fixes need `@mastra/core` 1.92 or later.
