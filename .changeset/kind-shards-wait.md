---
'@mastra/elasticsearch': patch
---

Deprecated memory and workflow storage in Elasticsearch (`MemoryElasticSearch` and `WorkflowsElasticSearch`). Both still work, but they don't support evented workflows, and durable agents on several servers can't hold a thread in storage or reject writes from a server that lost a run. Use `@mastra/pg` or `@mastra/libsql` for these domains. `ElasticSearchVector` is not deprecated.
