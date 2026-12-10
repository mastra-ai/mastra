---
'@mastra/factory': patch
---

Slack replies from `reply_in_thread` no longer ask for approval while Slack streams replies, which is the default. A streamed reply already shows in the thread while the model writes it. With `adapterOptions: { streaming: false }`, sessions that require approval hold the reply like any other tool.
