---
'@mastra/core': minor
---

Added prompt suggestions. After a run ends, an agent with memory can predict the user's next message and save it on the thread, so a chat composer can offer it as a one-key shortcut. It's off until you set `suggestNextPrompt`. The suggestion is written in the background and never delays `finish`. It also reaches `subscribeToThread()` subscribers and the run's `onPromptSuggestion`. The prompt suggestions API is experimental and may change in a minor release.

```ts
const agent = new Agent({
  // ...
  memory: new Memory(),
  defaultOptions: { suggestNextPrompt: true },
});
```

A run's `suggestNextPrompt` applies over the agent's default: `true` keeps the default's settings, `false` turns it off, and an object replaces them.
