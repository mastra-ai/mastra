---
'@mastra/core': patch
---

Fixed long Slack replies posting twice in reply mode when the run's steps are spread over several servers. The streamed reply is now kept and finished in place, whichever server runs the `reply_in_thread` call.
