---
'@mastra/core': patch
---

Agents now reject an OpenAI-style `{ messages: [...] }` object with a clear error. Previously `agent.generate({ messages })` failed deep inside the run with `Message with role "undefined"`. The error now names the wrapper and shows the accepted input: pass a string, a message, or an array of messages as the first argument, and options as the second.

```ts
// Before: failed with role "undefined"
await agent.generate({ messages: [{ role: 'user', content: 'Hello' }] });

// Pass the messages directly
await agent.generate([{ role: 'user', content: 'Hello' }]);
```

The check covers `generate()`, `stream()`, `streamUntilIdle()`, `network()`, `generateLegacy()` and `streamLegacy()`.
