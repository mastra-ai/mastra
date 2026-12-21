---
'@mastra/core': minor
'@mastra/schema-compat': minor
---

OpenAI tool schemas are now sent as written when OpenAI accepts them, and changed only where OpenAI would reject them. Before, Mastra listed every optional tool field as required and nullable and moved formats, patterns, lengths and number bounds into the description, and some models then filled fields they should have left out with placeholder values such as `"."` or `false`.

A tool without `strict` is now sent with `strict: false`. Its optional fields and fields with a default stay out of `required`, and its formats, patterns, lengths and bounds stay in the schema. Mastra only removes what OpenAI rejects in every mode: JavaScript-only regex syntax such as `\p{L}` or `(?<name>...)`, and object or array `enum` and `const` values. A root union of objects becomes one object, because OpenAI requires an object at the root.

For a strict tool (`strict: true`, Groq models, AI SDK v4 OpenAI models with structured outputs, or a native OpenAI request that is strict for another reason) Mastra applies OpenAI's strict-mode rules and nothing more:

- every property is required, and an optional property also accepts `null`, which Mastra turns back into `undefined` only if the original field does not allow `null`. Explicit `null` values survive for nullable and nullish fields in both modes; an optional property whose schema is `false` is sent as `{ "type": "null" }`
- every object gets `additionalProperties: false`
- keywords strict mode rejects are removed: `allOf` (merged), `oneOf` (sent as `anyOf`), `not`, `if`/`then`/`else`, `uniqueItems`, `contains`, `minProperties`/`maxProperties`, `propertyNames`, `dependentRequired`, `dependentSchemas`, string formats other than the nine OpenAI supports, regex lookaround and backreferences, and keywords next to `$ref`
- fine-tuned (`ft:`) models also lose length, range, pattern and format keywords
- a removed format, pattern, `uniqueItems`, `not`, `contains` or `if`/`then`/`else`, and the length, format and `minItems` keywords a fine-tuned model loses, is described in the property's `description` (for example `Must match the regular expression ^(?!0)\d+$.`), so the model still follows it; number ranges, `multipleOf`, `maxItems` and a pattern only a fine-tuned model loses are not described
- a schema over OpenAI's strict limits (10 levels of nesting, 5,000 properties, and on Chat Completions 1,000 enum values) throws an `OpenAISchemaLimitError` that says which limit it exceeds, so the schema is never sent. It is thrown when the tool is built, from `applyOpenAICompatTransforms` and `applyOpenAICompatToTools` (which are strict by default), and when an AI SDK v5 request is strict for another reason

Mastra still validates tool arguments against the original schema, so removed keywords are still checked. In an AI SDK v5 native OpenAI or Azure request that is strict for another reason, a tool sent without strict that has a `z.record()` field now sends that field as key/value entries instead of being sent with its open map, which OpenAI rejects. A removed JavaScript-only regex is also described in the `description`. Mastra's own `x-optional` and `x-date` markers are no longer sent to OpenAI, and a `null` sent for a non-nullable optional field inside a recursive schema, on the union branch the arguments match, or behind a `$ref` to a definition named `''` is now read as left out, like any other non-nullable optional field. Arguments for an array without an item schema reach validation unchanged.

`OpenAISchemaCompatLayer`, `OpenAIReasoningSchemaCompatLayer`, `applyOpenAICompatTransforms` and `applyOpenAICompatToTools` take a new `{ strict }` option. It defaults to `true`. `OpenAISchemaCompatLayer.processZodType` now returns its input unchanged: the OpenAI rules apply to the JSON Schema that is sent, not to the Zod schema.

```ts
const layer = new OpenAISchemaCompatLayer(modelInfo, { strict: false });
const tools = applyOpenAICompatToTools(myTools, modelInfo, { strict: false });
```
