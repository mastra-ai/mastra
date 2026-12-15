---
'@mastra/slack': minor
---

Expanded the default Slack app manifest scopes so Mastra-minted agent apps can run the full `slackChannelTools()` toolset from `@mastra/connect`, and added `SlackProvider.getAgentBotToken(agentId)` to read the decrypted bot token of an agent's active installation.

New default bot scopes: `channels:manage`, `channels:join`, `groups:write`, `mpim:write`, `reactions:read`, `pins:read`, `pins:write`, `users:read.email`, `users:write`, `team:read`, `usergroups:read`, `emoji:read`, `dnd:read`, and `conversations.connect:write`. Newly created agent apps request them automatically. Existing apps receive the updated manifest on the next config check, but Slack only grants new scopes after a workspace admin reinstalls the app — until then, tools that need a missing scope fail with `missing_scope`.
