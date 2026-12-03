---
'@mastra/core': patch
---

Fixed agents on the evented engine losing their non-identity scopes, such as `org:<id>`, when a model step runs on a worker. The knowledge-scopes snapshot left those scopes out and pinned Knowledge pages for them were not delivered. A worker now trusts the scopes on a step's event when they match the scopes the run saved at start. Scopes a processor or tool wrote or deleted during the run still give the run nothing, as on the default engine.
