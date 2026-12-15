---
'@mastra/core': patch
---

Fixed durable agents ignoring the structured output schema that `prepareStep` or an input processor sets for a step. Durable agents now validate and build the step's answer with that schema, as regular agents do:

- The caller gets the object the step's schema builds. Before, durable agents validated it against the run's schema, failing answers the step's schema accepts and returning fields it doesn't define.
- When the model hit its output limit partway through a tool call, the run now fails with the truncation error and runs, publishes and saves no tool call. Before, durable agents ran the tool with empty arguments.
