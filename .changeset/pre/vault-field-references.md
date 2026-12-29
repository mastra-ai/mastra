---
'@mastra/core': minor
---

Added Vault grants that hold several named secrets, such as a username and password. Tools use them by reference, so the values never reach the tool or the model.

```ts
const grant = await vault.grants.create({
  orgId: 'default',
  userId: 'user-1',
  delegateAgentId: 'support-agent', // The agent whose tools may use it
  label: 'Acme login',
  hosts: ['api.acme.com'],
  credential: { type: 'fields', values: { username, password } },
});

// Inside a tool
await ctx.vault.fetch('https://api.acme.com/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    username: `{{vault:${grant.id}.username}}`,
    password: `{{vault:${grant.id}.password}}`,
  }),
});
```

References work in headers, JSON bodies and form bodies, and only for hosts the grant allows. Vault refuses references in headers it does not forward, such as `cookie`. Set `header` and `format` on the credential to send the fields as a header automatically.
