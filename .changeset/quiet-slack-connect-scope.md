---
'@mastra/slack': patch
---

The default Slack app manifest no longer requests `conversations.connect:write`. Slack requires a workspace admin with shared-channel permission to approve any app that requests it, which blocked installs for everyone else. Existing apps keep the scopes they were granted until their manifest changes or they are reinstalled.
