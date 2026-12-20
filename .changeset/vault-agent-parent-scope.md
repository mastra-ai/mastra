---
'@mastra/core': minor
---

Vault bindings can now borrow an agent's project- or org-level grant, not only a user's. An agent can bind a server in any environment of its project to the grant it was given, and revoking that grant cuts the server off on its next request.

```ts
const grant = await vault.grants.create({ orgId, projectId, agentId, label: 'platform', credential });

const server = await vault.bind({
  orgId,
  projectId,
  environmentId,
  agentId,
  target: { type: 'server', serverId: environmentId },
  bindingId: environmentId,
  proxyUrl,
});
await server.grants.add({ label: 'platform', credential: { type: 'parent', grantId: grant.id } });
```
