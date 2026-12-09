---
'@mastra/client-js': patch
'@mastra/react': patch
---

Workspace file listings and changes now say why a workspace is unavailable in a new optional `reason` field: `not-started`, `gone`, `unsupported`, `attach-failed` or `unreadable`.

```ts
const listing = await client.getFactoryWeb().workspaceTree(sessionId, '');
if (!listing.available && listing.reason === 'gone') {
  // The session's sandbox no longer exists.
}
```
