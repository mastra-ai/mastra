---
'@mastra/core': minor
---

Agents with channels now get the channel tools (`add_reaction`, `remove_reaction`) automatically on runs in a channel conversation (an inbound message, or a memory thread linked to a channel), so channel replies can react to messages. Other runs on the same agent don't get them. You no longer need to pass `tools: { ...channels.getTools() }`. Tools you define on the agent with the same name still take precedence. Set `tools: false` in the channels config to turn this off.

```ts
const agent = new Agent({
  id: 'support',
  name: 'Support',
  model: 'openai/gpt-5-mini',
  instructions: 'Help users in Slack.',
  channels: { adapters: { slack: slackAdapter }, tools: false }, // opt out of add_reaction / remove_reaction
});
```
