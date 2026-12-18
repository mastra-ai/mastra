---
'@mastra/core': minor
---

Added a per-tool `description` option to workspace tool config, so you can change the text the model reads for a built-in workspace tool without rewriting tools in a processor. Pass a string to replace the built-in description, or a function that receives `defaultDescription` (plus `requestContext` and `workspace`) to trim or extend it.

```ts
new Workspace({
  sandbox,
  tools: {
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
      description: 'Run a shell command in the sandbox. It has no network access.',
    },
    [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: {
      description: ({ defaultDescription }) => defaultDescription.split('\n\n')[0],
    },
  },
});
```

Also corrected the background `execute_command` description: leaving `timeout` out no longer claims the process keeps running, since sandboxes such as Docker apply their own default timeout.
