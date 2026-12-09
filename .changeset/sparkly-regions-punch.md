---
'@mastra/factory': patch
'@mastra/connect': patch
---

Added `connectionConfig` to `createConnectSession`, for providers that need connection settings before a session can start, such as a self-hosted GitLab instance's hostname.

```ts
await connect.createConnectSession('gitlab-self-hosted', {
  connectionConfig: { hostname: 'gitlab.example.com' },
});
```
