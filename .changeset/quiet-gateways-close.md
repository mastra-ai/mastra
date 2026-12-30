---
'@mastra/core': patch
---

Fixed channel connections that reconnected without a delay and could not be closed.

- **Rejected Discord logins:** a Discord bot that can't log in now tries again after 5 seconds, with a delay that doubles up to 5 minutes. Before, a wrong bot token reconnected in a tight loop, which can make Discord reset the token.
- **Shutdown:** `mastra.shutdown()` now closes Discord and iMessage gateways, Slack Socket Mode, and Telegram polling. `mastra.removeAgent()` closes them for the removed agent, unless it is a stored agent.
- **Adding a platform:** connecting another platform to an agent no longer opens a second connection for the platforms it already had. If the new platform fails to start, the agent keeps answering on the others.
- **Webhooks:** a channel webhook gets a 503 response when the channels take longer than 10 seconds to start.

Connecting another platform reconnects the agent's Discord and iMessage gateways and Slack Socket Mode. Discord does not resend messages that arrive meanwhile, unless another process is connected.
