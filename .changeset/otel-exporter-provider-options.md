---
'@mastra/otel-exporter': minor
---

Added the provider options of each model call to the exported model call span, so you can group and compare calls by reasoning effort or thinking settings in your OpenTelemetry backend.

```ts
await agent.generate('Summarize this ticket', {
  providerOptions: { openai: { reasoningEffort: 'low' } },
});
// The chat span now carries:
// mastra.model_inference.provider_options = '{"openai":{"reasoningEffort":"low"}}'
```

Model settings with no `gen_ai.request.*` attribute, such as `maxRetries`, are exported as `mastra.model_inference.parameters`. Request headers are not exported.
