---
'@mastra/factory': minor
---

Choose which words make the agent skip a message in a Slack thread it follows. By default it skips messages that start with `aside`. Pass `ignorePrefixes` to use other words or phrases, or `[]` to turn it off:

```ts
new SlackIntegration({
  signingSecret,
  ignorePrefixes: ['aside', 'off topic'],
});
```
