---
'@mastra/core': patch
---

Fixed streamed Slack replies being posted twice when a durable agent's steps run on more than one server.

This applies to agents that use `replyMode` with streaming on and register `reply_in_thread` on the agent, in runs with a memory thread. In those runs the server that streams a reply now finishes it as soon as the model has written it, so the server that runs the tool call no longer posts it again. The reply is complete in the thread before the call is approved or run.
