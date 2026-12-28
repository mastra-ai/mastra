---
'mastracode': minor
'@mastra/code-sdk': minor
---

Added experimental prompt suggestions, off by default. Open `/settings` and set **Prompt suggestions (experimental)** to **On**, and after each reply the input shows the message you're likely to send next as dimmed text. Press Tab to fill it in, then edit it or press Enter to send it. Typing hides it, and it comes back once the input is empty again, until your next message.

A low-cost model from your signed-in providers writes the suggestion, the same one the automatic memory roles pick, with thinking turned off. The choice is saved as `preferences.promptSuggestions` and applies from your next message. While it's off, no extra model call is made. Resuming a thread offers the suggestion saved on it.

Headless and ACP runs make no suggestion call. A host built on `createMastraCode()` that shows suggestions can turn them on with `promptSuggestions`, for every run or for the runs it picks:

```ts
await createMastraCode({
  promptSuggestions: ({ requestContext }) => requestContext.get('channel') === undefined,
});
```
