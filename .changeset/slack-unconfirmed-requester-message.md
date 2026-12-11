---
'@mastra/slack': minor
---

Added `unconfirmedRequesterMessage` to the Slack provider. It sets the text an approval card shows in place of its buttons when Mastra can't confirm who asked for the tool call, so nobody in the channel can answer it.

```ts
new SlackProvider({
  unconfirmedRequesterMessage: "Couldn't confirm who asked. Approve it from the agent's chat on the web.",
});
```
