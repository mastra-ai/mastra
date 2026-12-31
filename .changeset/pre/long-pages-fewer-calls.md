---
'@mastra/core': patch
---

Fixed slow Knowledge re-embedding of long pages. A request now holds as many tokens as the embedding model says it accepts, instead of always stopping at 8,192. Models that state no limit keep the 8,192 limit.

```ts
const embedder = Object.assign(openai.embedding('text-embedding-3-small'), {
  [Symbol.for('vercel.ai.embeddingModel.maxInputTokensPerCall')]: 300_000,
});
```
