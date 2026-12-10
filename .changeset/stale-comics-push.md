---
'@mastra/core': patch
---

Fixed streamed Slack replies being posted twice when a durable agent's steps run on more than one server. With `replyMode`, streaming on and `reply_in_thread` registered on the agent, the server that streams a reply now finishes it as soon as the model has written it, so the server that runs the tool call no longer posts it again.

With `reply_in_thread` registered on the agent, a streamed reply is now complete in the thread as soon as the model has written it, before the call is approved or run.
