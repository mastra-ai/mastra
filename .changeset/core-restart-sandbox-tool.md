---
'@mastra/core': minor
---

Agents can now recover a sandbox that stopped answering without losing their work. When a sandbox implements the new optional `restart()` method, the workspace adds a `mastra_workspace_restart_sandbox` tool. It reboots the sandbox: files are kept and running processes stop. The agent passes `recreate: true` to replace the sandbox with a fresh one instead, and the tool does that on its own when the sandbox is already gone.

Turn it off or require approval for recreates through the tools config:

```ts
const workspace = new Workspace({
  sandbox,
  tools: {
    [WORKSPACE_TOOLS.SANDBOX.RESTART_SANDBOX]: { requireApproval: ({ args }) => args.recreate === true },
  },
});
```

`createRestartSandboxTool()` is exported to wire the tool yourself.
