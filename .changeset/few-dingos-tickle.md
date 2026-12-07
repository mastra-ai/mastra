---
'@mastra/clickhouse': patch
'@mastra/pg': patch
'@mastra/duckdb': patch
---

Trace structures and lightweight trace lists now return each span's outcome and stop reason, so a run that a guardrail blocked or that stopped on a limit no longer reads as a success.
