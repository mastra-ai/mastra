---
'@mastra/core': patch
---

Fixed `agent.observe(runId)` ending before the run's answer was saved to memory. A reader reconnecting to a live run (for example `useChat({ resume: true })`) could see the stream end and reload thread history that did not yet contain the answer. When a run finishes normally, the observed stream now ends only after the run's finish handling is done — its memory save, output processors and `onFinish` callback — the same as the stream returned by `agent.stream()`.

If that finish handling fails, observers receive an error instead of `finish`. An aborted run still ends its observers promptly, so after an abort the observed `finish` can arrive before the final memory save.
