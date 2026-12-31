---
'@mastra/core': patch
---

Fixed parallel branches in evented workflows undoing each other's state changes. When one branch called `setState({ ...state, flagged: true })`, it also wrote back its old copy of every other key, which could overwrite a value another branch had just set. Now only the keys a branch changed are saved, as in the default engine.
