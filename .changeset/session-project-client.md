---
'@mastra/platform': minor
---

Pass `sessionToken: async () => getCurrentSessionToken()` to `MastraPlatform` to resolve host-managed user credentials per request. Projects inherit the provider, including for delegated Memory search and processors, read-only Knowledge, and sandbox requests. These operations require a server supporting user sessions.
