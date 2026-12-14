---
'@mastra/core': minor
---

`get_process_output` can now park a durable agent run on a background process's exit instead of costing model steps to poll it.

- `processWait: { mode: 'suspend' }` suspends the run when a `waitSeconds` wait runs out with the process still running. The run is resumed with that process's identity (`{ kind: 'sandbox-process-exit', pid }`) and the tool re-reads the same process — never a new one, and never a caller-supplied exit code. The payload carries process identity only: no command text, output, environment values or secrets. Needs a context that can suspend (a durable agent run); a direct call, or any context that cannot suspend, keeps the result it has always had, and a wait with no `waitSeconds` still just reads the output so far.
- `backgroundProcesses.onStart` receives the process identity (PID, plus the agent, thread, resource and run that started it) right after a background command is spawned and before its PID is returned, so a host can persist it. If that callback fails the tool reports the command as running with its tracking unsaved, rather than returning a retryable error that could start a second copy.

Both are off by default.

```ts
const workspace = new Workspace({
  sandbox,
  tools: {
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
      backgroundProcesses: { onStart: ({ pid, runId, threadId }) => persistProcess({ pid, runId, threadId }) },
    },
    [WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]: { processWait: { mode: 'suspend' } },
  },
});
```
