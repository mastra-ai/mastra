---
'@mastra/core': patch
---

Fixed follow-up messages sent with `sendSignal()` going unanswered when the active run ended right after receiving them. If `stopWhen`, an `onIterationComplete` hook returning `{ continue: false }`, or `maxSteps` stopped the run before the model saw the follow-up, the message was saved to the thread but no model ever responded. The follow-up now starts the next turn on the thread once the current run finishes, the same as a queued message. The message is still saved only once. This applies to both `Agent` and `DurableAgent`.
