---
'@mastra/core': patch
---

Fixed workflow runs mutating the caller's `initialState` object when `validateInputs` is `false` or the workflow has no `stateSchema`. Reusing one `initialState` object across runs no longer leaks state from one run into the next.
