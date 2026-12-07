---
'@mastra/factory': patch
---

Fixed Slack replies failing with "Tool not found" when a session's tool call ran on a different server than its model step. Slack sessions in reply mode with hidden reply text, including alert threads, now register `reply_in_thread` so every server can run it.
