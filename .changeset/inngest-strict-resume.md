---
'@mastra/inngest': patch
---

Inngest durable agents now reject `resume()` options that a process continuing the run can't get, such as `stopWhen` or `prepareStep`, the same way `stream()` does. Set them in the agent's `defaultOptions` instead.
