---
'@mastra/core': patch
---

Fixed long Slack replies posting twice in reply mode when the run's steps are spread over several servers. The streamed reply now stays as the one message, whichever server runs the `reply_in_thread` call.
