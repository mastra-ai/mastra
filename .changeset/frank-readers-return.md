---
'@mastra/core': patch
---

Fixed structured output on durable and evented agents. The process that runs the model step now publishes `object` and `object-result` on the run stream, before the step ends, so every reader of the run gets the structured result, including one that does not have the schema. A reader that has the schema still validates the result with it, so Zod refinements and transforms keep applying to `output.object`.

**Behavior change:** a structured output validation failure under `errorStrategy: 'strict'` now fails durable and evented runs, as it already does on a regular agent. The step ends with an `error` chunk and finish reason `error`, and error processors (`processAPIError`) can request a retry. Previously the run finished successfully and only the stream reader reported the error.
