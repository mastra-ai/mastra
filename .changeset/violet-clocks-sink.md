---
'@mastra/core': patch
---

Durable agents now run dynamic `workspace`, `memory` and `inputProcessors` functions once while preparing a run, instead of up to ten times. Each call still resolves them again, so a request context that you reuse and change between calls gets fresh values. Your input processors are now the same instances for input processing and for LLM requests, so state kept on a processor instance is shared between the two. Tool assembly of durable runs is now traced as `agent:prepare-tools` under the agent run span.
