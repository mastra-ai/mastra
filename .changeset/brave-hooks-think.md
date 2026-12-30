---
'@mastra/react': minor
---

Added `thinkingLevel` to the `modelSettings` of `useChat`. It sets how hard the agent's models think for that message, without building provider options in the browser.

```tsx
await sendMessage({ message: 'Summarize the release.', modelSettings: { thinkingLevel: 'high' } });
```
