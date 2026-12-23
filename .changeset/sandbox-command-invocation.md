---
'@mastra/core': minor
---

Added `invocation` to the options sandbox providers receive for commands run by the `execute_command` tool. It holds the `toolCallId` and, when known, the run, agent, thread and resource ids. Recovering a durable run repeats an interrupted tool call under the same `toolCallId`, so a custom provider can now detect the repeat and reuse the earlier command. Built-in providers ignore it.

```ts
async executeCommand(command, args, options) {
  const earlier = this.commands.get(options?.invocation?.toolCallId);
  if (earlier) return earlier.wait();
  // ...
}
```
