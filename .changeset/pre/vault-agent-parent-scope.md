---
'@mastra/core': minor
---

Vault bindings can now borrow an agent's project-level grant, not only a user's. An agent can bind a server in any environment of the same project to the grant it was given, and revoking that grant cuts the server off on its next request. Agent grants never reach across projects: an agent's org-level grant does not back bindings inside a project, while user grants keep inheriting from the project and org as before.

```ts
const grant = await vault.grants.create({ orgId, projectId, agentId, label: 'platform', credential });

const server = await vault.bind({
  orgId,
  projectId,
  environmentId,
  agentId,
  target: { type: 'server', serverId: environmentId },
  proxyUrl,
});
// Save server.id with the environment so you can recover or shut it down later.
await server.grants.add({ label: 'platform', credential: { type: 'parent', grantId: grant.id } });
```
