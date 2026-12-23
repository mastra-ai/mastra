---
'@mastra/ai-sdk': patch
---

Fixed the types and tool lists of nested agent parts (`data-tool-agent` and `data-tool-agent-step`).

- `AgentDataPart` and `AgentStepDataPart` now match the data clients receive. Tool calls and results are flat, and `steps`, `status` and `pendingToolCalls` are typed.
- `staticToolCalls`, `dynamicToolCalls`, `staticToolResults` and `dynamicToolResults` were always empty on finished steps. They now list the step's tools.

The shape of the data sent to clients is unchanged. Code that followed the old types was reading `undefined` and will now get a type error:

```ts
// Before: compiled, but `payload` was undefined at runtime
part.data.toolCalls[0].payload.toolName;

// After
part.data.toolCalls[0].toolName;
```

Fixes [#32326](https://github.com/mastra-ai/mastra/issues/32326).
