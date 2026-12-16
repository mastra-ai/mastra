---
'@mastra/arize': minor
---

Added Phoenix human annotations for ratings and comments recorded with `addFeedback()`, including feedback on completed runs. Feedback is automatic when you use the Phoenix endpoint environment variables. Set `signals.feedback` for a directly configured Phoenix URL.

```ts
// Before
new ArizeExporter({ endpoint: 'http://localhost:6006/v1/traces' });

// After
new ArizeExporter({
  endpoint: 'http://localhost:6006/v1/traces',
  signals: { feedback: true },
});
```
