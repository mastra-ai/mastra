---
'@mastra/core': patch
---

Fixed durable agents running a tool call with empty arguments when the model hit its output limit partway through the call while `prepareStep` or an input processor set the step's structured output schema. The run now fails with the truncation error and runs, publishes and saves no tool call, matching regular agents. Durable agents now also validate such a step's answer with the step's schema instead of skipping validation.
