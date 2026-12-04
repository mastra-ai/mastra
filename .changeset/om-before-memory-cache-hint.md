---
'@mastra/memory': patch
---

Observational memory now also hints where the agent's instructions end and its memory context begins, so a prompt cache can keep the instructions cached when memory rewrites its observations. Each hint is `providerOptions.mastra.cacheBoundary: true` with a `boundaryName` that says which boundary it marks: `'before-observations'` on the system message just before memory's context, and `'after-observations'` on the last observation chunk. A hint without a name, from an older `@mastra/memory`, means `'after-observations'`. Both apply to one model call only, are never stored, and are never sent to a provider. Chat Completions endpoints get neither hint.
