---
'mastra': patch
---

Studio's trace **Scores** popover, its count, the score drawer and a thread turn's Scores view now list every score of the trace. A live scorer on an agent that runs inside a workflow step or as a sub-agent saves its score on that agent's span, and Studio showed **Scores (0)** for it. Against a server older than this read, Studio still lists the root span's scores. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336).
