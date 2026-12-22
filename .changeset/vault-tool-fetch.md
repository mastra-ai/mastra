---
'@mastra/core': minor
---

Tools can now call APIs with Vault credentials through `ctx.vault.fetch`. Vault attaches the credential for the request host; the tool only gets the `Response`.

```ts
const listRepos = createTool({
  id: 'list-repos',
  description: 'List GitHub repositories',
  execute: async (_input, ctx) => {
    const res = await ctx.vault!.fetch('https://api.github.com/user/repos');
    return res.json();
  },
});
```

`ctx.vault` is set when `Mastra` has a `vault`. Each tool call gets its own session, opened on the first `fetch` and ended when the call finishes, even if it throws. Calls with no authenticated user and no agent throw `VaultUnavailableError`. Audit records include `context: { toolName, agentId, runId }`.
