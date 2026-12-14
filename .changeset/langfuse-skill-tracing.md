---
'@mastra/langfuse': minor
---

Added skill tracing for Langfuse. Set `skills` under `metadata.langfuse` to report which skills a model call could use. Langfuse shows them on the Skills tab of each generation.

```ts
await agent.generate('Can I get a refund?', {
  tracingOptions: {
    metadata: {
      langfuse: { skills: [{ name: 'refund-policy', version: 2 }] },
    },
  },
});
```
