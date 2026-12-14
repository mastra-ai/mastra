---
'@mastra/slack': minor
---

Added `resolveResourceId` and `resolveThreadId` options to `SlackProvider`. Slack conversations can now be stored under your app's user id instead of always `slack:<Slack user id>`. Both options take the same functions as the matching `AgentChannels` options and apply to new Slack threads; leaving them out keeps the current behavior.

```ts
const slack = new SlackProvider({
  resolveResourceId: async ({ message, defaultResourceId }) =>
    (await lookupAppUser(message.author.userId)) ?? defaultResourceId,
});
```
