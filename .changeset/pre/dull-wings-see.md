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

The option needs a `@mastra/core` that supports it. With an older core, the provider throws when `dispatchAgent` is set instead of running every thread on the default agent.
