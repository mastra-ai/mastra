---
'@mastra/server': minor
'@mastra/client-js': patch
---

Added an optional `thinkingLevel` (`off`, `low`, `medium`, `high`, `xhigh` or `max`) to agent requests and to each entry of a stored agent's `modelList`. The server asks each model to think in its own provider's form, so clients send only the level.

```ts
await client.getAgent('release-notes').stream('Summarize the release.', { thinkingLevel: 'high' });
```
