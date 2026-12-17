---
'@mastra/core': minor
---

Vault grants can now be owned by an agent, and user-owned grants can name the agents allowed to use them.

```ts
await vault.grants.create({
  orgId: 'org_1',
  userId: 'user_alice',
  label: 'GitHub',
  hosts: ['api.github.com'],
  credential: { type: 'source', source: 'mastra-connect', params: { connectionId: 'conn_1' } },
  audience: { agentIds: ['agent_pr_reviewer'] },
});

await vault.grants.create({ orgId: 'org_1', agentId: 'agent_deploy_bot', label: 'Deploy', hosts: ['api.github.com'], credential });
```

A user-owned grant without an `audience` is usable only by that user; agents acting for the user are refused. Listed agents can use it only while acting for the owner. Agent-owned grants are usable only by that agent. Org-owned grants are removed. The audience is covered by the grant's integrity MAC, and `VAULT_GRANTS_SCHEMA` gains a nullable `audience` column that storage adapters must persist.
