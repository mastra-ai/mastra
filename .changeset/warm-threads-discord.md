---
'@mastra/factory': minor
---

Added Discord. People can start and continue Factory sessions by mentioning your bot or sending it a direct message, and approve tool calls with buttons in the thread. Each person links their Discord account first, and direct message sessions stay private.

```ts
import { DiscordIntegration } from '@mastra/factory/integrations/discord/integration';

new DiscordIntegration({
  applicationId: process.env.DISCORD_APPLICATION_ID,
  botToken: process.env.DISCORD_BOT_TOKEN,
  clientSecret: process.env.DISCORD_CLIENT_SECRET,
});
```

Update `mastra` together with `@mastra/factory`: it contains the Factory UI, and an older one can't show Discord.

A Factory runs one chat platform, so use either Slack or Discord. See [Discord](https://factory.mastra.ai/configure/discord) for setup.
