---
'@mastra/memory': patch
---

Observational memory now also hints where the agent's instructions end and its memory context begins, so a prompt cache can keep the instructions cached when memory rewrites its observations. The hint is `providerOptions.mastra.cacheBoundary: 'before-memory'` on the system message just before memory's context, next to the existing `cacheBoundary: true` hint on the last observation chunk. Both apply to one model call only, are never stored, and are never sent to a provider. Chat Completions endpoints get neither hint.
