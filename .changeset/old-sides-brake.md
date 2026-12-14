---
'@mastra/pg': patch
---

Improved experiment throughput on PostgreSQL. Result writes from concurrent experiment items no longer wait for each other, and progress updates take a single query. With `pipeline: true`, experiment result inserts and upserts and dataset batch inserts also take fewer network round trips. On a link with 80 ms latency, a 500-item experiment at concurrency 5 went from 4 to about 15 items per second, or about 28 with `pipeline: true`.
