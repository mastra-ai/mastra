---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Hosts can use `knowledge.createTools({ read: true, principals: ['agent:support'], listReadableScopes: true })` to show readable scopes in `knowledge_list` without `from`. The default still lists only held scopes. The updated stores support listing grants across parent boundaries without changing the run's principals.
