---
'@mastra/core': minor
---

Added `invocation` to the options sandbox providers receive for commands run by the `execute_command` tool. It holds the `toolCallId` and, when known, the run, agent, thread and resource ids. Recovering a durable run repeats an interrupted tool call under the same `runId` and `toolCallId`, so a custom provider can now detect the repeat and reuse the earlier command. A `toolCallId` is only unique within its run, so always check both. Built-in providers ignore it.

```ts
async executeCommand(command, args, options) {
  const { runId, toolCallId } = options?.invocation ?? {};
  const key = runId && toolCallId ? JSON.stringify([runId, toolCallId]) : undefined;
  const earlier = key ? this.commands.get(key) : undefined;
  if (earlier) return earlier.wait();
  // Start the command, and store it under `key` when there is one.
}
```
