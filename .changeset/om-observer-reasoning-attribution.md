---
'@mastra/memory': patch
---

Observational Memory now labels assistant reasoning as `assistant private thought:` so the Observer can distinguish it from user speech. Reasoning remains included by default. Set `observation.observeReasoning` to `false` to omit it from the Observer's input and shared thread context.
