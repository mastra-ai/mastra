---
'@mastra/slack': minor
---

Slack cards now post as Slack's native card block when they fit, and agents can post Block Kit and change their approval cards.

- **Native cards by default.** A short card with text and up to three buttons, like a tool approval card or a card from `render_card`, posts as Slack's bordered card block. Other cards post as header and section blocks, as before, and so does a native card Slack refuses. Button action IDs and the notification text stay the same. Set `nativeCards: false` to keep the previous look.
- **Block Kit tools.** A new `createSlackBlockKitTools()` gives the agent two tools that post to Slack. `createSlackTools()` stays read-only, so existing agents don't gain them on upgrade.
- **`postBlocks` tool.** Posts any Block Kit blocks, such as a container with a code block. Slack's errors come back to the agent so it can fix the blocks and try again.
- **`setApprovalCard` tool.** When someone asks the agent to change how approval cards look, it saves Block Kit blocks with `{{tool}}`, `{{args}}`, and `approve` and `deny` buttons. It posts a preview first and saves the card only if Slack accepts it. Every approval the Slack app posts after that uses it, in every channel and for every user, and anyone the agent talks to can ask for a change. The buttons keep the Approve and Deny labels, and Mastra adds a line with the tool and its arguments below the card.

```ts
const agent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  instructions: 'You help the support team.',
  model: 'openai/gpt-6.2-sol',
  tools: { ...createSlackTools(), ...createSlackBlockKitTools() },
});

const slack = new SlackProvider({
  // Optional: keep header and section blocks for every card
  nativeCards: false,
});
```
