---
'@mastra/core': patch
---

Fixed structured output on durable and evented agents. The process that runs the model step now builds the structured result and publishes `object` and `object-result` on the run stream before the step ends, so every reader of the run gets it, including one that does not have the schema. A reader that has the schema still validates the result with it, so Zod refinements and transforms keep applying to `output.object`.

Partial `object` chunks stream as the text arrives. The final `object-result` is published once output processors' `processOutputStep` has accepted the answer or asked for a retry. When the model step builds the result and `processOutputStep` rejects the answer for good, durable and evented runs publish no `object-result` for it, and `output.object` resolves to `undefined`.

**When the reader still builds the result**

In these cases the model step publishes no structured result. The reader builds it from the text after the step, as before, and a validation failure is reported by the reader without failing the run:

- the call, or a resume, passes `outputProcessors` and the model step runs on a worker in another process, which does not have those processors;
- an input processor or `prepareStep` gives the step its own structured output schema;
- the agent has output processors and the model step runs on a worker that holds no processor state for the run.

With a structuring model (`structuredOutput.model`), the structured result is built at the end of the run and still arrives after `step-finish`.

**Behavior changes**

- When the model step builds the result, a structured output validation failure under `errorStrategy: 'strict'` now fails durable and evented runs, as it already does on a regular agent. The step ends with an `error` chunk and finish reason `error`, and error processors (`processAPIError`) can request a retry. Previously the run finished successfully and only the stream reader reported the error.
- A durable or evented run that fails no longer saves `metadata.structuredOutput` on the assistant message, as on a regular agent.
- With a structuring model, the `object` and `object-result` chunks no longer pass through the reader's output processors, as on a regular agent.
- When the model step runs on a worker in another process, that worker only has the JSON schema saved with the run, without Zod refinements, transforms or preprocessing. A value that only the original Zod schema accepts (for example through `z.coerce`) then fails the run under `strict`, and under `warn` the reader gets no object for it.

**Migrating from the old strict-failure behavior**

`errorStrategy` defaults to `'strict'`. Before, a durable or evented run whose answer failed validation finished with reason `stop` and succeeded; only the stream reported the validation error. Now, when the model step builds the result, the run fails, like a regular agent. When the reader builds it (the cases listed above), the stream still reports the validation error and the run's finish reason does not change.

```ts
const result = await agent.stream('Extract the user', {
  structuredOutput: { schema: userSchema },
});

// Before: 'stop', and the run succeeded; only the stream reported the validation error
// After, when the model step builds the result: 'error', with the validation error in `result.error`
const finishReason = await result.finishReason;
```

To keep the run successful when the answer does not validate, choose a non-fatal strategy:

```ts
await agent.stream('Extract the user', {
  structuredOutput: {
    schema: userSchema,
    errorStrategy: 'fallback',
    fallbackValue: { name: 'unknown' },
  },
});

// Or log a warning and finish without an object:
await agent.stream('Extract the user', {
  structuredOutput: { schema: userSchema, errorStrategy: 'warn' },
});
```
