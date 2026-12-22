---
'@mastra/core': patch
---

Fixed `agent.observe(runId)` ending before the run's answer was saved to memory. A reader reconnecting to a live run (for example `useChat({ resume: true })`) could see the stream end and reload thread history that did not yet contain the answer. The observed stream now ends only after the run's final memory save, the same as the stream returned by `agent.stream()`.

The run's `finish` event is now published once the run's finish work is done: memory saves, output processors, scorers, and your `onFinish` callback. If that work fails, observers receive an error instead of `finish`.
