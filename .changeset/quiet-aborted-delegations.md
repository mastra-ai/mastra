---
'@mastra/core': patch
---

Fixed a run that was aborted during a sub-agent delegation ending as a tripwire instead of aborted. When an input processor stops the next step because the run's abort signal already fired (as Observational Memory does), the stream now ends with an `abort` chunk and `finishReason: 'aborted'`, like any other aborted run.
