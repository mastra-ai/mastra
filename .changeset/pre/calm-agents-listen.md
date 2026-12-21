---
'@mastra/core': minor
---

Vault grants can now be owned by an agent, and a user-owned grant can name one agent allowed to use it.

```ts
// Alice lets her PR reviewer agent use her GitHub connection
await vault.grants.create({
  orgId: 'org_1',
  userId: 'user_alice',
  delegateAgentId: 'agent_pr_reviewer',
  label: 'GitHub for PR Reviewer',
  hosts: ['api.github.com'],
  credential: { type: 'source', source: 'mastra-connect', params: { connectionId: 'conn_1' } },
});

// The deploy bot has its own credential
await vault.grants.create({
  orgId: 'org_1',
  agentId: 'agent_deploy_bot',
  label: 'Deploy',
  hosts: ['api.github.com'],
  credential,
});
```

A user-owned grant without `delegateAgentId` is usable only by that user; agents acting for the user are refused. The delegate agent can use it only while acting for the owner. To allow another agent, create another grant; revoking one leaves the others intact. Agent-owned grants are usable only by that agent. Org-owned grants are removed. `delegateAgentId` is covered by the grant's integrity MAC, and `VAULT_GRANTS_SCHEMA` gains a nullable `delegateAgentId` column that storage adapters must persist.
