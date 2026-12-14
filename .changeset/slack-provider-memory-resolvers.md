---
'@mastra/slack': minor
---

Added a `resolveThreadId` option to `SlackProvider`, so you can choose the Mastra thread id for a new Slack thread, as with `AgentChannels`. It runs after `resolveResourceId`, receives the resolved owner, and applies to new Slack threads for both connected agents and agent controllers. Leaving it out keeps the current behavior.

```ts
const slack = new SlackProvider({
  resolveResourceId: async ({ message, defaultResourceId }) =>
    (await lookupAppUser(message.author.userId)) ?? defaultResourceId,
  resolveThreadId: ({ resourceId, defaultThreadId }) => `${resourceId}:${defaultThreadId}`,
});
```
