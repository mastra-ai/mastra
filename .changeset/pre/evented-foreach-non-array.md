---
'@mastra/core': patch
---

Fixed workflow runs hanging or staying `running` when the step before `.foreach()` does not return an array. If it returns `null` or `undefined`, the run now fails with an error that says so. If it returns an object or a number, evented workflows now finish with an empty result, as default workflows already did. See [#34090](https://github.com/mastra-ai/mastra/issues/34090).
