---
'@mastra/auth-workos': minor
---

Added WorkOS client options so applications can configure request timeouts, retries, and other SDK transport settings.

```ts
// Before: WorkOS used its default timeout and retry policy.
const fga = new MastraFGAWorkos({
  apiKey: process.env.WORKOS_API_KEY,
  clientId: process.env.WORKOS_CLIENT_ID,
});

// After: configure the WorkOS client created by Mastra.
const fga = new MastraFGAWorkos({
  apiKey: process.env.WORKOS_API_KEY,
  clientId: process.env.WORKOS_CLIENT_ID,
  clientOptions: {
    timeout: 5_000,
    maxRetries: 0,
  },
});
```
