---
'@mastra/factory': patch
---

Fixed Slack slash commands running without checking who sent them. Before, someone who had not connected their Slack account could run a command in a conversation where a teammate had already used one, or in any conversation when no source control was set up. The same went for someone connected to another organization.

A command now follows the same rules as a message or an approval click: it runs as the person who sent it, and only if they may use that session. Otherwise nothing runs. Someone who has not connected their account gets a private card to connect it, if your Factory has a public URL (`MASTRACODE_PUBLIC_URL` or `MASTRACODE_CHANNELS_PUBLIC_URL`).

If the session that commands in a conversation used was deleted, the next command starts a new one. The old conversation stays stored, and the new session does not see it.

**Direct messages**

- Commands and messages in the same direct message now each have their own session. Before, using both left one of them without a session: messages sent after a command stopped getting an answer.
- A command sent in a direct message now starts a private session. Before, the whole organization could see it. Sessions already started this way stay visible to the organization.
- Direct messages that stopped getting an answer because of an earlier command work again.
