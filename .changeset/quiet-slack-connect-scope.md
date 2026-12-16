---
'@mastra/slack': patch
'@mastra/connect': patch
---

The default Slack app manifest no longer requests `conversations.connect:write`. Slack requires a workspace admin with shared-channel permission to approve any app that requests it, which blocked installs for everyone else. Existing apps keep the scopes they were granted until their manifest changes or they are reinstalled.

`slackChannelTools()` no longer includes `slack_invite_shared`, since it needs that scope. Use `tools()` with a platform `slack` connection to invite people through Slack Connect.
