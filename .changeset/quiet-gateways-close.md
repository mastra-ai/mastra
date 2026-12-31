---
'@mastra/core': patch
---

Fixed three problems with chat channel connections.

- **Rejected logins:** a Discord bot that can't log in now waits 5 seconds before it tries again, and longer each time, up to 5 minutes. Before, a wrong bot token reconnected in a tight loop, which can make Discord reset the token.
- **Shutdown:** `mastra.shutdown()` now stops receiving Discord and iMessage messages first, and closes Slack sockets and Telegram polling after the drain. It waits up to 2 seconds for them to close. The Discord connection that `DiscordProvider` opens is not covered and stays open until the process exits. Durable and evented agents running in that process can still post their replies during the drain. Runs of other agents are aborted, as before.
- **New workers:** a worker that picks up a run while its channels are still starting now waits for them and posts the reply. Before, this only worked for Slack, and other platforms lost the reply. The wait ends 10 seconds after the channels begin starting, and the run then goes on without posting. This limit is new for Slack.
