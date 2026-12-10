---
'@mastra/core': patch
---

Fixed streamed Slack replies being posted twice when a durable agent's steps run on more than one server.

This applies to agents that use `replyMode` with streaming on and register `reply_in_thread` from `createChannelReplyTool` with `streaming: true` on the agent, in runs with a memory thread and without tool authorization (FGA). In those runs the server that streams a reply now finishes it as soon as the model has written it, before the call runs, so the server that runs the tool call no longer posts it again.

With `streaming: true`, `reply_in_thread` now posts without asking for approval, also in runs that require approval for their other tools, because a streamed reply shows in the thread while the model writes it. Pass `streaming: true` to `createChannelReplyTool` when you register it on the agent. With streaming off, a run that requires approval holds `reply_in_thread` like any other tool.

With tool authorization (FGA) configured, replies are no longer streamed into the thread. The tool call posts each reply whole once the call is authorized, so a denied reply never shows.
