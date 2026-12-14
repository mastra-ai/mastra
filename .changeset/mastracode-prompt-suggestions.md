---
'mastracode': minor
'@mastra/code-sdk': minor
---

After each reply, the input now shows the message you're likely to send next as dimmed text. Press Tab to fill it in, then edit it or press Enter to send it. Typing hides it, and it comes back once the input is empty again, until your next message.

A low-cost model from your signed-in providers writes the suggestion, the same one the automatic memory roles pick, with thinking turned off. To turn suggestions off, open `/settings` and set **Prompt suggestions** to **Off**. The choice is saved as `preferences.promptSuggestions` and applies from your next message. Resuming a thread offers the suggestion saved on it.

Only hosts that show the suggestion make one: the TUI and Factory pass `promptSuggestions: true` to `createMastraCode()`. Headless and ACP runs make no suggestion call.
