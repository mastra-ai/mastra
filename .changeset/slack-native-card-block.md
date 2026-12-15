---
'@mastra/slack': minor
---

Added a `nativeCards` option to `SlackProvider` that posts cards as Slack's native blocks.

- A short card with text and up to three buttons, like a tool approval card, posts as Slack's bordered card block.
- A bigger card with a title, such as one with code blocks, fields, a table, or more buttons, posts as a container block holding the same content as before.
- Anything else, like an untitled card that doesn't fit a card block, a chart, or more than ten blocks, posts as header and section blocks, as it does today.

Button action IDs and the notification text stay the same. Leaving the option out keeps the current behavior.

```ts
const slack = new SlackProvider({
  nativeCards: true,
});
```
