---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added host-only scope deletion with an explicit page count. Use knowledge.deleteScope({ scope, expectedScopeId, expectedPages, deletedBy }); nested scopes are preserved. The optional expectedScopeId binds deletion to a confirmed scope identity. Preflight refusals return status 'refused' and a reason; successful calls return status 'completed' with counts. Batch failures throw and can follow committed batches.
