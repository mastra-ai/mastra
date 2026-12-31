---
'@mastra/core': patch
---

Fixed three problems with chat channel connections.

- **Rejected logins:** a Discord bot that can't log in now waits 5 seconds before it tries again, and longer each time, up to 5 minutes. Before, a wrong bot token reconnected in a tight loop, which can make Discord reset the token.
- **Shutdown:** `mastra.shutdown()` now stops receiving Discord and iMessage messages first, lets running replies finish, then closes Slack sockets and Telegram polling.
- **New workers:** a worker that picks up a run while its channels are still starting now waits for them and posts the reply. Before, this only worked for Slack, and other platforms lost the reply.
