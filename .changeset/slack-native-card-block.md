---
'@mastra/slack': minor
---

Slack cards now post as Slack's native card block when they fit, and agents can post Block Kit and change their approval cards.

- **Native cards by default.** A short card with text and up to three buttons, like a tool approval card or a card from `render_card`, posts as Slack's bordered card block. Other cards post as header and section blocks, as before. Button action IDs and the notification text stay the same. Set `nativeCards: false` to keep the previous look.
- **`postBlocks` tool.** `createSlackTools()` gives the agent a tool to post any Block Kit blocks, such as a container with a code block. Slack's errors come back to the agent so it can fix the blocks and try again.
- **`setApprovalCard` tool.** When someone asks the agent to change how approval cards look, it saves Block Kit blocks with `{{tool}}`, `{{args}}`, and `approve` and `deny` buttons. It posts a preview first and saves the card only if Slack accepts it. Every approval after that uses it, and the buttons keep the Approve and Deny labels.

```ts
const agent = new Agent({
  tools: { ...createSlackTools() },
});

const slack = new SlackProvider({
  // Optional: keep header and section blocks for every card
  nativeCards: false,
});
```
