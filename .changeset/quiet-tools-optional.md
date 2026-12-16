---
'@mastra/core': minor
'@mastra/schema-compat': minor
---

OpenAI tools now keep their optional fields optional. Before, Mastra listed every optional tool field as required and nullable for OpenAI models, and some models then filled fields they should have left out with placeholder values, such as `"."` or `false`. A tool without `strict` is now sent with `strict: false`, and its optional fields and fields with a default stay out of `required`. Set `strict: true` on a tool to keep the strict rewrite. Mastra still removes string formats and patterns OpenAI doesn't accept, and still turns a `null` sent for an optional field into `undefined`.

When a request to a native OpenAI model is strict anyway (another tool sets `strict: true`, or strict structured output is on), Mastra prepares the other tools for strict mode too, so OpenAI accepts the request. Groq models keep the strict rewrite, because Groq validates tool calls strictly. So do AI SDK v4 OpenAI models with structured outputs, which send every tool strict.

`OpenAISchemaCompatLayer` and `OpenAIReasoningSchemaCompatLayer` take a new `{ strict }` option. It defaults to `true`, the current behaviour.

```ts
const layer = new OpenAISchemaCompatLayer(modelInfo, { strict: false });
```
