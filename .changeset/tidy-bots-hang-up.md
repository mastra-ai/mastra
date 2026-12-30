---
'@mastra/discord': minor
---

Fixed the Discord Gateway connection staying open after `mastra.shutdown()`. `@mastra/core` now opens, retries, and closes the connection, so its messages go to your Mastra logger instead of the console.

**Requires `@mastra/core` 1.92 or later**

`DiscordProvider` throws on a `@mastra/core` version that can't close the connection. Upgrade `@mastra/core` together with `@mastra/discord`. If you only use slash commands and buttons, you can turn the Gateway off instead:

```ts
new DiscordProvider({ gateway: false });
```

**Revoked bot tokens**

A revoked token is now tried again, at most every 5 minutes. Before, the provider stopped trying until you called `configure()` with a new token. `configure()` still connects with the new token right away.
