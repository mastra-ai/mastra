---
'@mastra/slack': minor
---

Added a `nativeCards` option to `SlackProvider` that posts cards as Slack's native card block, a bordered card with a title, subtitle, body, and up to three buttons. Tool approval cards and other short cards use it. A card with fields, tables, images, selects, more than three buttons, or text over Slack's card limits is still posted as header and section blocks. Button action IDs and the notification text stay the same. Leaving the option out keeps the current behavior.

```ts
const slack = new SlackProvider({
  nativeCards: true,
});
```
