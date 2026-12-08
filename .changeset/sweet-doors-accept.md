---
'@mastra/core': patch
'@mastra/client-js': patch
---

Trace structures (`getStructure`) and lightweight trace lists (`listTracesLight`) now include each span's `outcome`, `stopReason` and `stopReasonContext`. A run that a guardrail blocked or that stopped on a limit ends without an error, so these fields are what lets a trace view tell it apart from a success.
