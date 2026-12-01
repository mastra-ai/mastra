---
'@mastra/memory': patch
---

Observational memory now names the end of its stable context for model adapters that cache prompts. On each model call it sets `providerOptions.mastra.cacheBoundary: true` on the last observation chunk it rendered. A system instruction that only looks like a chunk never gets the flag. The flag is set on that call's prompt only: it is never stored with messages, the memory record or the thread, and provider adapters never send `providerOptions.mastra`. Chat Completions endpoints get no flag, so their requests are unchanged.
