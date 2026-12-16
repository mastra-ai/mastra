---
'@mastra/connect': patch
---

`slackChannelTools()` no longer includes `slack_invite_shared`, because the default Slack app manifest no longer requests the `conversations.connect:write` scope it needs. Configs that still list `slack_invite_shared` in `allowTools` or `disallowTools` keep working; the name is ignored. Use `tools()` with a platform `slack` connection to invite people through Slack Connect.
