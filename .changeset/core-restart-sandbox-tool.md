---
'@mastra/core': minor
---

Added `createRestartSandboxTool()` so agents can recover a sandbox that stopped answering without losing their work. By default it reboots the sandbox: files are kept and running processes stop. The agent passes `recreate: true` to replace the sandbox with a fresh one instead, and the tool does that on its own when the sandbox is already gone.

```ts
import { createRestartSandboxTool } from '@mastra/core/workspace';

const agent = new Agent({
  // ...
  workspace,
  tools: { restart_sandbox: createRestartSandboxTool({ requireApproval: ({ recreate }) => recreate === true }) },
});
```

Sandboxes can now implement an optional `restart()` method to support it.
