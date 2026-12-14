---
'@mastra/slack': minor
---

`SlackProvider` now passes `resolveResourceId` to the agent's channels, so you can choose who owns a new Slack thread's memory, as with `AgentChannels`. Before, the provider dropped the option.

```ts
new SlackProvider({
  resolveResourceId: async ({ message, defaultResourceId }) =>
    (await linkedUserId(message.author.userId)) ?? defaultResourceId,
});
```
