---
'@mastra/slack': minor
'@mastra/discord': minor
'@mastra/teams': minor
'@mastra/telegram': minor
---

Added the `dispatchAgent` option to the Slack, Discord, Teams, and Telegram providers. The option is forwarded to every connected agent so each channel thread can run on a different agent.

```ts
const slack = new SlackProvider({
  // getThreadEngine reads the engine pin saved with the thread
  dispatchAgent: async ({ threadId }) => ((await getThreadEngine(threadId)) === 'evented' ? eventedAgent : undefined),
});
```

These providers now require `@mastra/core` 1.92.0 or later. If your project pins an older core, update it alongside the provider:

```diff
- "@mastra/core": "1.91.0"
+ "@mastra/core": "^1.92.0"
```
