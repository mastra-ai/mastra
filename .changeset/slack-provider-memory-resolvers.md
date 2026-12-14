---
'@mastra/slack': minor
---

Added `resolveResourceId` and `resolveThreadId` options to `SlackProvider`. Slack conversations can now be stored under your app's user id instead of the default `slack:<Slack user id>` (agents) or `channel:<Slack thread id>` (agent controllers). Both options take the same functions as the matching `AgentChannels` options and apply to new Slack threads for both connected agents and agent controllers; leaving them out keeps the current behavior.

```ts
const slack = new SlackProvider({
  resolveResourceId: async ({ message, defaultResourceId }) =>
    (await lookupAppUser(message.author.userId)) ?? defaultResourceId,
});
```
