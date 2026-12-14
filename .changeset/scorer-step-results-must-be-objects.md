---
'@mastra/core': patch
---

Scorer `preprocess` and `analyze` steps must now return an object. Before, a step that returned a string, number, array, or `null` passed `scorer.run()`, but agent live scoring dropped the score without any message. Now TypeScript flags these return types, and `scorer.run()` and live scoring both fail with an error that names the scorer and the step:

```
Scorer 'len' preprocess step must return an object, got string. Wrap the value in an object, e.g. { text } or { items }.
```

Wrap the value in an object to fix it:

```ts
// Before
.preprocess(({ run }) => getText(run.output))
// After
.preprocess(({ run }) => ({ text: getText(run.output) }))
```

Live scoring failures are now logged as errors that include the scorer ID, so a score that could not be saved no longer disappears silently.
