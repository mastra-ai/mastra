---
'@mastra/core': minor
---

Added two opt-in settings to `execute_command` so a long command no longer has to block the agent.

- `foregroundDetachMs`: a foreground command still running after this many milliseconds moves to the background. The tool returns the output so far and the PID, the command keeps running, and the agent can follow it with `get_process_output`.
- `backgroundProcesses.notifyOnExit`: when a command the agent is no longer waiting on exits, the agent that started it gets a notification with the exit code and the last lines of output, and an idle thread is woken by it. Needs the `notifications` storage domain. A process that hit its timeout still notifies. A process stopped with `kill_process` sends nothing. One stopped by a cancelled run is noted on the thread without waking it, so the agent sees it on its next turn.

Both are off by default, so nothing changes unless you set them.

```ts
const workspace = new Workspace({
  sandbox,
  tools: {
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
      foregroundDetachMs: 30_000,
      backgroundProcesses: { notifyOnExit: true },
    },
  },
});
```
