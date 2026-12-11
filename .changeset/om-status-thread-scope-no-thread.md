---
'@mastra/server': patch
---

Fixed `GET /memory/observational-memory` returning a 500 error when called without a `threadId` for an agent whose Observational Memory uses thread scope. It returns `{ record: null }` again, as before.
