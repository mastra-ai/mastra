---
'@mastra/core': patch
---

Fixed scores being dropped silently when a scorer's `preprocess` or `analyze` step returns a value that is not an object. Before, a step that returned a string, number, boolean, array, or `null` passed `scorer.run()`, but agent live scoring (and other paths that save scores) failed validation and saved nothing, without printing anything.

Such results are now saved wrapped in an object under `value`:

```ts
.preprocess(({ run }) => getText(run.output)) // returns 'some text'
// saved as preprocessStepResult: { value: 'some text' }
```

`scorer.run()` still returns the raw value, and objects are saved unchanged. Returning an object is still the recommended shape.

Live scoring failures are now also logged as errors that include the scorer ID, and an invalid score payload raises an error that names the scorer.
