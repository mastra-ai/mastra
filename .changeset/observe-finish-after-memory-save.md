---
'@mastra/core': patch
---

Fixed `agent.observe(runId)` ending before the run's answer was saved to memory. A reader reconnecting to a live run (for example `useChat({ resume: true })`) could see the stream end and reload thread history that did not yet contain the answer. The observed stream now ends only after the run's final memory save, the same as the stream returned by `agent.stream()`.
