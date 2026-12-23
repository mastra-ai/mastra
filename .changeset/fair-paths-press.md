---
'@mastra/core': minor
---

Added `ToolResultTruncationProcessor`, an input processor that keeps large tool results out of the prompt. A tool result over the token budget reaches the model as a short numbered preview, and the model reads the rest with a `readToolResult` tool: a page at a time, all at once (leave out `limit`), or by searching for a term. Your app, the stream and stored history keep the full result.

```ts
import { Agent } from '@mastra/core/agent';
import { ToolResultTruncationProcessor } from '@mastra/core/processors';

const agent = new Agent({
  // ...
  tools: { queryDatabase },
  inputProcessors: [new ToolResultTruncationProcessor({ maxTokens: 300, previewLines: 3 })],
});
```

The model then sees, for example:

```text
Use readToolResult with toolCallId="call_1" and optional pattern. Lines: 482
1   [
2   {"total":200,"vendor":"Vendor 0"},
3   {"total":200,"vendor":"Vendor 1"},
Next offset=4
```

Results stay in memory by default. Set `storage: 'workspace'` to write each large result to a file in the agent's workspace instead. The model reads it with the workspace file tools it already has, and no `readToolResult` tool is added. `storage: 'auto'` writes a file when the workspace can write to the results directory and the model can call the workspace read tool, and keeps the result in memory otherwise.

```ts
new ToolResultTruncationProcessor({ maxTokens: 300, storage: 'workspace' }); // or 'auto'
```
