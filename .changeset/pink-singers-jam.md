---
'@mastra/factory': patch
---

Fixed Slack replies failing with "Tool not found" when a session's tool call ran on a different server than its model step. Slack sessions, including alert threads, now always have `reply_in_thread` available.
