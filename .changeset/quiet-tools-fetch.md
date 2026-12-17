---
'@mastra/core': minor
---

Added `ctx.vault` for tools. Tools can call `ctx.vault.fetch()` to reach third-party APIs with the authenticated user's or agent's Vault grant, without seeing the credential.

```typescript
const vault = new Vault({
  storage,
  tools: { principal: ({ user, authUser }) => ({ orgId: authUser.organizationId, userId: user.id }) },
  onAudit: record => console.info(record),
});
const mastra = new Mastra({ vault });

// in a tool
const res = await ctx.vault?.fetch('https://api.github.com/user/repos');
```

`ctx.vault` is only set for authenticated requests. Vault keeps its own storage, so `mastra.setStorage()` doesn't change where grants are read from.
