---
'@mastra/core': minor
---

Added `ToolResultTruncationProcessor`, a processor that keeps large tool results out of the prompt. When a tool returns a result over the token budget, the model receives a short numbered preview and reads the rest with a `readToolResult` tool: a page at a time, all at once (leave out `limit`), or by searching for a term. The preview is made once, when the tool returns, and every later request sends it again unchanged, so the prompt cache stays valid. Your app, the stream and stored history keep the full result.

Add one instance to both `inputProcessors` and `outputProcessors`:

```ts
import { Agent } from '@mastra/core/agent';
import { ToolResultTruncationProcessor } from '@mastra/core/processors';

const truncation = new ToolResultTruncationProcessor({ maxTokens: 300, previewLines: 3 });

const agent = new Agent({
  // ...
  tools: { queryDatabase },
  inputProcessors: [truncation],
  outputProcessors: [truncation],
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

The model reads the rest of a result from the conversation history by default. Set `storage: 'workspace'` to write each large result to a file in the agent's workspace instead. The model reads it with the workspace file tools it already has, and no `readToolResult` tool is added. `storage: 'auto'` writes a file when the workspace can write to the results directory and the model can call the workspace read tool, and reads from history otherwise.

```ts
new ToolResultTruncationProcessor({ maxTokens: 300, storage: 'workspace' }); // or 'auto'
```

A large tool error is not shortened, because output processors don't run when a tool throws.

An output processor that commits a replacement model output for a tool result can now save other values beside it under `providerMetadata.mastra`. They are kept on every engine. The evented engines used to drop them.
