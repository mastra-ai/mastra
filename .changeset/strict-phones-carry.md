---
'@mastra/core': patch
---

Durable and evented agents now settle structured output for each answer the way regular agents do:

- **`null` in optional fields:** whether `null` becomes `undefined` now depends on the model that gave the answer (for example OpenAI strict mode), not on every model in the fallback list. A non-strict model's `null` is kept even when a strict fallback model is configured. Runs started before upgrading keep the `null` handling they started with, including when they are observed or finished in another process.
- **Saved object:** when `prepareStep` or an input processor sets a step's schema or error handling, memory now saves the object that step returned. Previously the saved message had no object, or one shaped by the agent's schema.
