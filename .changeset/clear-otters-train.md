---
'@mastra/core': minor
---

Added `toolSchemaCompat` to `Agent`. Set it to `false` to send every tool's input schema as written, without the provider-specific rewrites Mastra applies for the agent's model. This helps when a model fills optional tool fields with placeholder values: for OpenAI models those rewrites list every optional field as required and nullable. The setting turns off the rewrites for every provider. For Gemini, Anthropic, DeepSeek and Llama models the rewrites remove schema keywords those providers don't support, so with `toolSchemaCompat: false` they may reject a schema that uses such keywords. Tools that processors add during a step follow the same setting. To turn the rewrites off for a single tool, set `strict: false` on that tool.

```ts
const agent = new Agent({
  id: 'knowledge-agent',
  model: 'openai/gpt-6-luna',
  tools: { searchPages },
  toolSchemaCompat: false,
});
```
