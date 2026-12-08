---
'@mastra/core': patch
---

Fixed workflow runs mutating the caller's `initialState` object when `validateInputs` is `false` or the workflow has no `stateSchema`. Plain objects and arrays in `initialState` are now copied per run, so reusing one `initialState` object across runs no longer leaks those values between runs. Other values, such as `Map`, `Set`, `Date`, or class instances, are still passed by reference.
