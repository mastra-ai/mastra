---
'@mastra/core': minor
---

Knowledge semantic search now checks page, note and sequence item revisions before ranking results. Existing vector indexes require a one-time full knowledge.reembed() using a contract 5 Knowledge store. Until that finishes, searches warn and use keywords only. Legacy indexes require manual removal. After a model switch completes, Knowledge automatically retires the previous revision-aware index in batches after a five-minute grace period. Stores without per-ID deletion need a full rebuild after 1,000 failed chunk deletions. Search uses keywords only during that rebuild.
