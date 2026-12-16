---
'@mastra/core': patch
---

**`onIterationComplete` gets the same context on regular, durable and evented agents.**

- A tool that failed has `error` set to an `Error` and `result` set to the error message the model received. Regular agents only put the message in `result`. Durable and evented agents set `error` to a plain object and left `result` empty.
- On regular agents, `maxIterations` is now 5 when neither `maxSteps` nor `stopWhen` is set, which is the limit the run stops at. It was `undefined`.
