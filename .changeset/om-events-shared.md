---
'@mastra/core': minor
'@mastra/playground-ui': patch
---

Added `@mastra/core/memory/om-events`, a browser-safe `omEventFromChunk` that turns Observational Memory `data-om-*` stream parts into the events the Agent Controller emits. The controller now uses it, and managed-agent sessions in the session view show memory budgets and the observing/reflecting phase from the thread stream.
