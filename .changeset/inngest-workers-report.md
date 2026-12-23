---
'@mastra/inngest': patch
---

Fixed Inngest durable agents dropping the `onStepFinish`, `onFinish`, `onError`, and `onAbort` callbacks in an agent's `defaultOptions` when the process that started the run is gone. The Inngest step that reaches each event now calls them. When a resumed run's deadline passes before a worker runs it, the `onError` that `defaultOptions` give the resume is called.
