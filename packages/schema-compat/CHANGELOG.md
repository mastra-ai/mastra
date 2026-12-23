# @mastra/schema-compat

## 1.5.0-alpha.4

### Patch Changes

- Fixed Gemini tool calls that returned empty objects for recursive child nodes. Mastra changes only what Gemini, or the AI SDK's Gemini conversion, rejects or ignores. Before, every schema was rewritten: `additionalProperties` and `$schema` were removed, type arrays became `nullable`, `z.any()` became a long `anyOf`, and every constraint was moved into description text. ([#33933](https://github.com/mastra-ai/mastra/pull/33933))

  AI SDK 6 now preserves nullability when converting to OpenAPI. Unrestricted fields such as `z.any()` and `resumeData` accept arrays containing nulls or nested arrays.

  What still changes, and why:

  - A recursive schema keeps its `$ref`. Before, recursion was cut off, and Gemini then sent child nodes as empty objects. Root self-references and pointers to nested schemas now point to root-level definitions, because the AI SDK conversion only follows those. For `@ai-sdk/google` 1.x, which ignores references, Mastra expands nested references. Cycles and references beyond 128 open definitions or 256 KiB of copied definitions fall back to a plain object. Recursive unions no longer cause a stack overflow when an optional argument is null.
  - The `allOf` that zod puts around a described `$ref` is merged into the property. With the wrapper, Gemini sent the object as a string. Mastra converts date strings in intersection members back to dates before validation. String discriminators select the matching object before Mastra removes omitted fields.
  - A root union of objects (for example `z.discriminatedUnion`) becomes one object, because Gemini needs an object root.
  - A tuple's `items` list becomes one `items` schema, and an array without `items` gets one. Gemini rejects both.
  - `oneOf` becomes `anyOf`. A type array whose types carry their own keywords (for example `items` or `properties`) is split into `anyOf` branches.
  - An `enum` or `const` that is not a non-empty string is removed, and its allowed values go into the description. A non-empty string `const` gets a matching `enum`.
  - `pattern`, `maxLength`, number bounds, `multipleOf`, item counts, `uniqueItems` and `contains` are also described in words, because the AI SDK conversion drops them or Gemini ignores them. So are closed objects without properties, record value types, `patternProperties`, `propertyNames`, `if`/`then`/`else`, and the `duration` and `relative-json-pointer` formats, which Gemini ignores. The keywords stay in the schema. One tool's descriptions quote at most 64 KiB of nested schemas; past that, the description says that a schema was omitted. When copies made for references would pass 64 KiB, they refer to nested definitions instead.
  - When a nullable field is sent as an `anyOf` with one other branch, its description moves into that branch. The AI SDK conversion keeps only the branch's description.

  Tool arguments are still validated against the original schema. A `null` that Gemini sends for an optional field that can't be null is read as left out.

- Fixed JSON Schema to Zod conversion so text from the schema always stays inside string literals in the generated code. A crafted schema could otherwise run code when it was compiled. ([#34052](https://github.com/mastra-ai/mastra/pull/34052))

## 1.5.0-alpha.3

### Patch Changes

- Fixed Groq tools requiring optional arguments by default. Mastra keeps those fields optional and sends maps as objects. For non-strict Groq tools, Mastra no longer adds `additionalProperties: false`. Models can send extra fields on open objects. Explicit closures and original input validation still apply. Mastra combines plain open object intersections and preserves other `allOf` constraints. When reading `oneOf` arguments, Mastra keeps optional fields declared outside the selected branch, including nested fields shared by both schemas. Tools that set `strict: true` keep the strict schema. ([#34128](https://github.com/mastra-ai/mastra/pull/34128))

## 1.5.0-alpha.2

### Patch Changes

- Fixed nullable tool fields being sent to Gemini with the unsupported `nullable` keyword when using AI SDK 7 Google models. They are now sent as standard JSON Schema null types. This also covers the fields that `autoResumeSuspendedTools` adds to every tool. Older AI SDK versions are unchanged. ([#34226](https://github.com/mastra-ai/mastra/pull/34226))

## 1.5.0-alpha.1

### Patch Changes

- Fixed a crash when validating Claude, DeepSeek and Meta tool calls with nonempty arrays whose JSON Schema omits `items`. Mastra now passes the array through to the original validator. ([#34130](https://github.com/mastra-ai/mastra/pull/34130))

## 1.5.0-alpha.0

### Minor Changes

- New export `isOpenAIStrictRootMap(schema)` from `@mastra/schema-compat` tells whether OpenAI strict mode sends a tool schema as `{ entries }` because its whole input is a map. ([#33597](https://github.com/mastra-ai/mastra/pull/33597))

  ```ts
  import { isOpenAIStrictRootMap } from '@mastra/schema-compat';

  isOpenAIStrictRootMap({ type: 'object', additionalProperties: { type: 'string' } }); // true
  ```

- OpenAI tool schemas are now sent as written when OpenAI accepts them, and changed only where OpenAI would reject them. Before, Mastra listed every optional tool field as required and nullable and moved formats, patterns, lengths and number bounds into the description, and some models then filled fields they should have left out with placeholder values such as `"."` or `false`. ([#33597](https://github.com/mastra-ai/mastra/pull/33597))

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

### Patch Changes

- OpenAI strict mode now keeps the contents of a `z.record()` field in a tool's input. Strict mode cannot express an object with open keys, so the field used to be sent as an empty closed object and the tool always received `{}`. It is now sent as a list of `{ key, value }` entries and read back into the map before the arguments are validated against the original schema: ([#33597](https://github.com/mastra-ai/mastra/pull/33597))

  ```ts
  const labelTool = createTool({
    id: 'label',
    inputSchema: z.object({ tags: z.record(z.string(), z.string()) }),
    strict: true,
    // The model sends tags as [{ key: 'color', value: 'red' }]; execute receives { color: 'red' }
    execute: async ({ tags }) => tags,
  });
  ```

  This applies to strict tools, Groq, AI SDK v4 OpenAI models with structured outputs, and tools in an AI SDK v5 OpenAI or Azure request that is strict for another reason. Key rules (`propertyNames` or a single `patternProperties` pattern) apply to `key`. A tool whose whole input is a map is sent as `{ entries: [...] }`. A key sent twice, or an entry that is not `{ key, value }`, is a validation error instead of one value silently winning. This holds for a whole-input map whose values can be anything too: the tool does not ask for approval or run, the call stays as the model sent it, and the model gets the error so it can retry. A background tool whose whole input is a map is sent as `{ _background, entries }`, so the `_background` option Mastra adds stays its own field; a map entry named `_background` is a validation error for such a tool. Any other object that mixes fixed keys with a map, or has more than one `patternProperties` pattern, throws `OpenAISchemaLimitError` when the tool is built instead of being sent closed. Strict conversion refuses a single key pattern that also permits unmatched keys. Without strict mode a map is sent as written and entry lists are not decoded. If an input matches both a strict map and a list, validation reports the ambiguity instead of guessing. A tool with `strict: false` is still sent as written, but when an AI SDK v5 OpenAI request is strict for another reason its map arrives as entries, so Mastra reads its arguments back the same way. If that tool's whole input is a map, the model wrapper that sent it as `{ entries }` rebuilds the map from the call.

## 1.4.4

### Patch Changes

- JSON Schema validation issues now carry `code` and `expected` for type errors, and `code` and `missingProperty` for missing required properties, on both Node and Cloudflare Workers. Tools can use them to tell the model what to fix (#32643). ([#33296](https://github.com/mastra-ai/mastra/pull/33296))

- Fixed `JSONSchema7`, `Schema` and `jsonSchema` exported from `@mastra/schema-compat` being typed as `any`. The published declarations pointed at a `json-schema/index.js` file that does not exist, so these exports silently lost their types in every project. They now resolve to the real types. ([#33234](https://github.com/mastra-ai/mastra/pull/33234))

- Fixed `zodToJsonSchema` ignoring the `root`, `relative` and `seen` reference strategies for Zod 4 schemas. Passing one of these strategies now emits `$ref` pointers to shared `$defs` for reused subschemas, and those definitions get the same nullable normalization as inline schemas. Calls that omit the strategy or pass `none` keep the existing inline output. Recursive Zod 4 schemas, which are always placed in `$defs`, now also get this nullable normalization inside their definitions. Fixes [#32467](https://github.com/mastra-ai/mastra/issues/32467). ([#33292](https://github.com/mastra-ai/mastra/pull/33292))

  ```ts
  const location = z.object({ city: z.string() });
  const trip = z.object({ origin: location, destination: location.optional() });

  zodToJsonSchema(trip, 'jsonSchema7', 'root');
  // properties.origin and properties.destination are now { $ref: '#/$defs/__schema0' }
  ```

## 1.4.4-alpha.1

### Patch Changes

- JSON Schema validation issues now carry `code` and `expected` for type errors, and `code` and `missingProperty` for missing required properties, on both Node and Cloudflare Workers. Tools can use them to tell the model what to fix (#32643). ([#33296](https://github.com/mastra-ai/mastra/pull/33296))

- Fixed `zodToJsonSchema` ignoring the `root`, `relative` and `seen` reference strategies for Zod 4 schemas. Passing one of these strategies now emits `$ref` pointers to shared `$defs` for reused subschemas, and those definitions get the same nullable normalization as inline schemas. Calls that omit the strategy or pass `none` keep the existing inline output. Recursive Zod 4 schemas, which are always placed in `$defs`, now also get this nullable normalization inside their definitions. Fixes [#32467](https://github.com/mastra-ai/mastra/issues/32467). ([#33292](https://github.com/mastra-ai/mastra/pull/33292))

  ```ts
  const location = z.object({ city: z.string() });
  const trip = z.object({ origin: location, destination: location.optional() });

  zodToJsonSchema(trip, 'jsonSchema7', 'root');
  // properties.origin and properties.destination are now { $ref: '#/$defs/__schema0' }
  ```

## 1.4.4-alpha.0

### Patch Changes

- Fixed `JSONSchema7`, `Schema` and `jsonSchema` exported from `@mastra/schema-compat` being typed as `any`. The published declarations pointed at a `json-schema/index.js` file that does not exist, so these exports silently lost their types in every project. They now resolve to the real types. ([#33234](https://github.com/mastra-ai/mastra/pull/33234))

## 1.4.3

### Patch Changes

- Fixed JSON Schema tool validation on Cloudflare Workers ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). Workers block the code generation Ajv relies on, so every tool whose input schema is JSON Schema (including workflows used as agent tools) failed with "Code generation from strings disallowed for this context", even for valid input. On Workers, validation now runs on `@cfworker/json-schema`. Bundlers that target Workers (Wrangler, the Cloudflare Vite plugin, the `cf` CLI) pick it up through the `workerd` export condition. Ajv is still used everywhere else. ([#32139](https://github.com/mastra-ai/mastra/pull/32139))

  Ajv isn't available on Workers, so passing `ajvOptions` to `toStandardSchema()` and calling `getAjv()` throw there. Three known differences from Ajv: `0.3` is accepted as a multiple of `0.1`, `a@b` is accepted as an `email`, and schemas that declare a `$schema` other than draft-07 or 2020-12 (such as 2019-09 or draft-04) are validated on Workers, while they fail validation elsewhere.

## 1.4.3-alpha.0

### Patch Changes

- Fixed JSON Schema tool validation on Cloudflare Workers ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). Workers block the code generation Ajv relies on, so every tool whose input schema is JSON Schema (including workflows used as agent tools) failed with "Code generation from strings disallowed for this context", even for valid input. On Workers, validation now runs on `@cfworker/json-schema`. Bundlers that target Workers (Wrangler, the Cloudflare Vite plugin, the `cf` CLI) pick it up through the `workerd` export condition. Ajv is still used everywhere else. ([#32139](https://github.com/mastra-ai/mastra/pull/32139))

  Ajv isn't available on Workers, so passing `ajvOptions` to `toStandardSchema()` and calling `getAjv()` throw there. Three known differences from Ajv: `0.3` is accepted as a multiple of `0.1`, `a@b` is accepted as an `email`, and schemas that declare a `$schema` other than draft-07 or 2020-12 (such as 2019-09 or draft-04) are validated on Workers, while they fail validation elsewhere.

## 1.4.2

### Patch Changes

- Escape discriminator property names in the Zod code generated by `jsonSchemaToZod`. A `oneOf` whose `discriminator.propertyName` needs escaping is now parsed as a plain union. ([#32161](https://github.com/mastra-ai/mastra/pull/32161))

## 1.4.2-alpha.0

### Patch Changes

- Escape discriminator property names in the Zod code generated by `jsonSchemaToZod`. A `oneOf` whose `discriminator.propertyName` needs escaping is now parsed as a plain union. ([#32161](https://github.com/mastra-ai/mastra/pull/32161))

## 1.4.1

### Patch Changes

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

## 1.4.1-alpha.0

### Patch Changes

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

## 1.4.0

### Minor Changes

- JSON Schema `format` keywords are now enforced when validating a plain JSON Schema ([#30113](https://github.com/mastra-ai/mastra/pull/30113))

  Previously a `format` (`email`, `uri`, `date-time`, ...) declared in a plain JSON Schema was ignored: the
  value passed validation and Ajv logged `unknown format "..." ignored in schema at path "..."`. The formats
  from `ajv-formats` are now registered on the Ajv instance used by `toStandardSchema()`, so invalid values
  are rejected instead.

  This affects every plain JSON Schema validated through `toStandardSchema()` — MCP tool inputs, core tool
  schemas and structured output. Schemas written with Zod or another Standard Schema library are unaffected.

  Two related changes come with it:

  - `format` is now checked, so values that used to be accepted are rejected. For `date-time`, replace values
    without a timezone (before: `2026-11-05T10:00:00`) with timezone-qualified values (after:
    `2026-11-05T10:00:00Z` or `2026-11-05T10:00:00+00:00`).
  - `formatMinimum` / `formatMaximum` on `date` / `date-time` now take effect.

  For direct `@mastra/schema-compat` callers, validate a timezone-qualified value:

  ```ts
  import { toStandardSchema } from '@mastra/schema-compat/adapters/json-schema';

  const schema = { type: 'string', format: 'date-time' } as const;
  const result = toStandardSchema(schema)['~standard'].validate('2026-11-05T10:00:00Z');
  ```

  If direct callers need the previous behavior, use
  `toStandardSchema(schema, { ajvOptions: { validateFormats: false } })`. MCP tool inputs, core tool schemas,
  and structured output do not expose this opt-out; supply format-valid values for those paths instead.

  Fixes [#29385](https://github.com/mastra-ai/mastra/issues/29385)

### Patch Changes

- Generate JSON Schema for OpenAPI request parameters and bodies from their accepted inputs, while keeping response schemas based on emitted outputs. Zod v4 schemas with defaults or transformations now expose the correct input/output representations. ([#30187](https://github.com/mastra-ai/mastra/pull/30187))

- Fixed Gemini rejecting tools whose input schema has a numeric, boolean or empty-string literal, such as `z.literal(1)`, `z.literal(true)` or `z.union([z.string(), z.literal('')])`. Gemini only accepts non-empty string enums, so one such field made every request to the agent fail with HTTP 400. These fields are now sent as their plain type with the allowed values in the description. String enums from external JSON Schema that omit `type` now get `type: "string"`. Tool arguments are still validated against your original schema. Fixes #29167. ([#29416](https://github.com/mastra-ai/mastra/pull/29416))

## 1.4.0-alpha.2

### Patch Changes

- Generate JSON Schema for OpenAPI request parameters and bodies from their accepted inputs, while keeping response schemas based on emitted outputs. Zod v4 schemas with defaults or transformations now expose the correct input/output representations. ([#30187](https://github.com/mastra-ai/mastra/pull/30187))

## 1.4.0-alpha.1

### Minor Changes

- JSON Schema `format` keywords are now enforced when validating a plain JSON Schema ([#30113](https://github.com/mastra-ai/mastra/pull/30113))

  Previously a `format` (`email`, `uri`, `date-time`, ...) declared in a plain JSON Schema was ignored: the
  value passed validation and Ajv logged `unknown format "..." ignored in schema at path "..."`. The formats
  from `ajv-formats` are now registered on the Ajv instance used by `toStandardSchema()`, so invalid values
  are rejected instead.

  This affects every plain JSON Schema validated through `toStandardSchema()` — MCP tool inputs, core tool
  schemas and structured output. Schemas written with Zod or another Standard Schema library are unaffected.

  Two related changes come with it:

  - `format` is now checked, so values that used to be accepted are rejected. For `date-time`, replace values
    without a timezone (before: `2026-11-05T10:00:00`) with timezone-qualified values (after:
    `2026-11-05T10:00:00Z` or `2026-11-05T10:00:00+00:00`).
  - `formatMinimum` / `formatMaximum` on `date` / `date-time` now take effect.

  For direct `@mastra/schema-compat` callers, validate a timezone-qualified value:

  ```ts
  import { toStandardSchema } from '@mastra/schema-compat/adapters/json-schema';

  const schema = { type: 'string', format: 'date-time' } as const;
  const result = toStandardSchema(schema)['~standard'].validate('2026-11-05T10:00:00Z');
  ```

  If direct callers need the previous behavior, use
  `toStandardSchema(schema, { ajvOptions: { validateFormats: false } })`. MCP tool inputs, core tool schemas,
  and structured output do not expose this opt-out; supply format-valid values for those paths instead.

  Fixes [#29385](https://github.com/mastra-ai/mastra/issues/29385)

## 1.3.18-alpha.0

### Patch Changes

- Fixed Gemini rejecting tools whose input schema has a numeric, boolean or empty-string literal, such as `z.literal(1)`, `z.literal(true)` or `z.union([z.string(), z.literal('')])`. Gemini only accepts non-empty string enums, so one such field made every request to the agent fail with HTTP 400. These fields are now sent as their plain type with the allowed values in the description. String enums from external JSON Schema that omit `type` now get `type: "string"`. Tool arguments are still validated against your original schema. Fixes #29167. ([#29416](https://github.com/mastra-ai/mastra/pull/29416))

## 1.3.17

### Patch Changes

- dependencies updates: ([#28417](https://github.com/mastra-ai/mastra/pull/28417))
  - Updated dependency [`json-schema-to-zod@^2.8.1` ↗︎](https://www.npmjs.com/package/json-schema-to-zod/v/2.8.1) (from `^2.7.0`, in `dependencies`)
  - Updated dependency [`zod-from-json-schema@0.5.2` ↗︎](https://www.npmjs.com/package/zod-from-json-schema/v/0.5.2) (from `^0.5.2`, in `dependencies`)
  - Updated dependency [`@ai-sdk/anthropic@^3.0.135` ↗︎](https://www.npmjs.com/package/@ai-sdk/anthropic/v/3.0.135) (from `^3.0.133`, in `devDependencies`)
  - Updated dependency [`@ai-sdk/google@^3.0.138` ↗︎](https://www.npmjs.com/package/@ai-sdk/google/v/3.0.138) (from `^3.0.135`, in `devDependencies`)
  - Updated dependency [`@ai-sdk/openai@^3.0.131` ↗︎](https://www.npmjs.com/package/@ai-sdk/openai/v/3.0.131) (from `^3.0.130`, in `devDependencies`)
  - Updated dependency [`@types/node@22.19.15` ↗︎](https://www.npmjs.com/package/@types/node/v/22.19.15) (from `22.20.5`, in `devDependencies`)
  - Updated dependency [`arktype@^2.2.9` ↗︎](https://www.npmjs.com/package/arktype/v/2.2.9) (from `^2.2.0`, in `devDependencies`)

## 1.3.17-alpha.0

### Patch Changes

- dependencies updates: ([#28417](https://github.com/mastra-ai/mastra/pull/28417))
  - Updated dependency [`json-schema-to-zod@^2.8.1` ↗︎](https://www.npmjs.com/package/json-schema-to-zod/v/2.8.1) (from `^2.7.0`, in `dependencies`)
  - Updated dependency [`zod-from-json-schema@0.5.2` ↗︎](https://www.npmjs.com/package/zod-from-json-schema/v/0.5.2) (from `^0.5.2`, in `dependencies`)
  - Updated dependency [`@ai-sdk/anthropic@^3.0.135` ↗︎](https://www.npmjs.com/package/@ai-sdk/anthropic/v/3.0.135) (from `^3.0.133`, in `devDependencies`)
  - Updated dependency [`@ai-sdk/google@^3.0.138` ↗︎](https://www.npmjs.com/package/@ai-sdk/google/v/3.0.138) (from `^3.0.135`, in `devDependencies`)
  - Updated dependency [`@ai-sdk/openai@^3.0.131` ↗︎](https://www.npmjs.com/package/@ai-sdk/openai/v/3.0.131) (from `^3.0.130`, in `devDependencies`)
  - Updated dependency [`@types/node@22.19.15` ↗︎](https://www.npmjs.com/package/@types/node/v/22.19.15) (from `22.20.5`, in `devDependencies`)
  - Updated dependency [`arktype@^2.2.9` ↗︎](https://www.npmjs.com/package/arktype/v/2.2.9) (from `^2.2.0`, in `devDependencies`)

## 1.3.16

### Patch Changes

- Bump for npm ([#27221](https://github.com/mastra-ai/mastra/pull/27221))

## 1.3.16-alpha.0

### Patch Changes

- Bump for npm ([#27221](https://github.com/mastra-ai/mastra/pull/27221))

## 1.3.15

### Patch Changes

- Fixed Azure OpenAI GPT models filling optional tool inputs with made-up values. They now leave optional inputs empty, as they already do through `@ai-sdk/openai`. This applies when the Azure deployment name contains an OpenAI model name, such as `gpt-4o`, `my-gpt5-deployment` or `o3-mini`. Deployments with other names, such as `production`, and non-OpenAI models served through Azure behave as before. ([#26680](https://github.com/mastra-ai/mastra/pull/26680))

- Fixed two OpenAI errors with tool inputs and structured output: ([#26979](https://github.com/mastra-ai/mastra/pull/26979))

  - Optional tool inputs that accept more than one type can now be left empty. Before, OpenAI models filled them with made-up values.
  - Structured output with a field that has free-form keys, such as `z.record(z.string(), z.string())`, now works on OpenAI instead of failing with a 400 error. These schemas are sent without strict mode. To keep strict mode anyway, set `providerOptions.openai.strictJsonSchema: true`.

## 1.3.15-alpha.0

### Patch Changes

- Fixed Azure OpenAI GPT models filling optional tool inputs with made-up values. They now leave optional inputs empty, as they already do through `@ai-sdk/openai`. This applies when the Azure deployment name contains an OpenAI model name, such as `gpt-4o`, `my-gpt5-deployment` or `o3-mini`. Deployments with other names, such as `production`, and non-OpenAI models served through Azure behave as before. ([#26680](https://github.com/mastra-ai/mastra/pull/26680))

- Fixed two OpenAI errors with tool inputs and structured output: ([#26979](https://github.com/mastra-ai/mastra/pull/26979))

  - Optional tool inputs that accept more than one type can now be left empty. Before, OpenAI models filled them with made-up values.
  - Structured output with a field that has free-form keys, such as `z.record(z.string(), z.string())`, now works on OpenAI instead of failing with a 400 error. These schemas are sent without strict mode. To keep strict mode anyway, set `providerOptions.openai.strictJsonSchema: true`.

## 1.3.14

### Patch Changes

- Fixed TypeScript types for Standard Schemas that transform their input, such as Effect's `Schema.toStandardSchemaV1(Schema.DateFromString)`. Tool `execute` functions now receive the transformed output type instead of a union of input and output types. Tool `requestContextSchema` now accepts these schemas, and tool request context is typed with the transformed output. ([#26815](https://github.com/mastra-ai/mastra/pull/26815))

  ```typescript
  const DateSchema = Schema.toStandardSchemaV1(Schema.Struct({ date: Schema.DateFromString }));

  const tool = createTool({
    id: 'schedule',
    description: 'Schedules an event',
    inputSchema: DateSchema,
    requestContextSchema: DateSchema,
    execute: async ({ date }, { requestContext }) => {
      date.toISOString(); // date is typed as Date
      requestContext.get('date').toISOString(); // request context value is typed as Date
    },
  });
  ```

## 1.3.14-alpha.0

### Patch Changes

- Fixed TypeScript types for Standard Schemas that transform their input, such as Effect's `Schema.toStandardSchemaV1(Schema.DateFromString)`. Tool `execute` functions now receive the transformed output type instead of a union of input and output types. Tool `requestContextSchema` now accepts these schemas, and tool request context is typed with the transformed output. ([#26815](https://github.com/mastra-ai/mastra/pull/26815))

  ```typescript
  const DateSchema = Schema.toStandardSchemaV1(Schema.Struct({ date: Schema.DateFromString }));

  const tool = createTool({
    id: 'schedule',
    description: 'Schedules an event',
    inputSchema: DateSchema,
    requestContextSchema: DateSchema,
    execute: async ({ date }, { requestContext }) => {
      date.toISOString(); // date is typed as Date
      requestContext.get('date').toISOString(); // request context value is typed as Date
    },
  });
  ```

## 1.3.13

### Patch Changes

- Fixed OpenAI strict-mode schema preparation rejecting `allOf` object schemas with properties named `constructor`, `toString`, or `__proto__`. ([#25655](https://github.com/mastra-ai/mastra/pull/25655))

## 1.3.13-alpha.0

### Patch Changes

- Fixed OpenAI strict-mode schema preparation rejecting `allOf` object schemas with properties named `constructor`, `toString`, or `__proto__`. ([#25655](https://github.com/mastra-ai/mastra/pull/25655))

## 1.3.12

### Patch Changes

- Fixed structured output validation failing when optional fields inside `.nullable()` or `.nullish()` objects or arrays were returned as `null`. They are now dropped, matching the behavior for non-nullable parents. ([#25276](https://github.com/mastra-ai/mastra/pull/25276))

- Fixed `zodToJsonSchema` so nullable Zod v4 enums and literals still accept `null`. A field like `z.enum(['red', 'blue']).nullable()` was exported as `{ type: ['string', 'null'], enum: ['red', 'blue'] }`, which rejects `null`. The exported schema now lists `null` among the allowed values, so tool parameters, OpenAPI schemas and dataset schemas match the Zod schema again. Fixes [#24516](https://github.com/mastra-ai/mastra/issues/24516). ([#25086](https://github.com/mastra-ai/mastra/pull/25086))

- Fixed OpenAI tools failing silently when they have optional number parameters with a `format`, such as `pageSize: { type: "integer", format: "int32" }`. These tools now return responses as expected. ([#25067](https://github.com/mastra-ai/mastra/pull/25067))

## 1.3.12-alpha.1

### Patch Changes

- Fixed structured output validation failing when optional fields inside `.nullable()` or `.nullish()` objects or arrays were returned as `null`. They are now dropped, matching the behavior for non-nullable parents. ([#25276](https://github.com/mastra-ai/mastra/pull/25276))

## 1.3.12-alpha.0

### Patch Changes

- Fixed `zodToJsonSchema` so nullable Zod v4 enums and literals still accept `null`. A field like `z.enum(['red', 'blue']).nullable()` was exported as `{ type: ['string', 'null'], enum: ['red', 'blue'] }`, which rejects `null`. The exported schema now lists `null` among the allowed values, so tool parameters, OpenAPI schemas and dataset schemas match the Zod schema again. Fixes [#24516](https://github.com/mastra-ai/mastra/issues/24516). ([#25086](https://github.com/mastra-ai/mastra/pull/25086))

- Fixed OpenAI tools failing silently when they have optional number parameters with a `format`, such as `pageSize: { type: "integer", format: "int32" }`. These tools now return responses as expected. ([#25067](https://github.com/mastra-ai/mastra/pull/25067))

## 1.3.11

### Patch Changes

- Fixed JSON Schema adapter declarations to use bundled Ajv types, so consumers do not need a separate Ajv installation. Ajv remains bundled as a development dependency. ([#23998](https://github.com/mastra-ai/mastra/pull/23998))

- Fixed `@mastra/schema-compat/json-to-zod` failing with "jsonSchemaToZod is not a function" when loaded from CommonJS, and generated schemas now use `z.record(z.string(), value)` so JSON Schemas with `additionalProperties` or `patternProperties` validate correctly on Zod v4 before 4.4.0 (including zod@3.25's `zod/v4`). Fixes dataset `addItem` and tool schema conversion crashing on record-shaped schemas. See https://github.com/mastra-ai/mastra/issues/23993 ([#24049](https://github.com/mastra-ai/mastra/pull/24049))

- Fixed tool schema handling for Claude models hosted on Google Vertex (`@ai-sdk/google-vertex/anthropic`). ([#24108](https://github.com/mastra-ai/mastra/pull/24108))

  The Google compatibility layer matched on the `googleVertex` provider prefix and rewrote nullable fields into OpenAPI `nullable: true`, which Claude ignores. Claude on Vertex now uses the Anthropic compatibility layer, so `string | null` parameters keep JSON Schema `type: ['string', 'null']`. Gemini on Vertex is unchanged.

## 1.3.11-alpha.1

### Patch Changes

- Fixed JSON Schema adapter declarations to use bundled Ajv types, so consumers do not need a separate Ajv installation. Ajv remains bundled as a development dependency. ([#23998](https://github.com/mastra-ai/mastra/pull/23998))

- Fixed tool schema handling for Claude models hosted on Google Vertex (`@ai-sdk/google-vertex/anthropic`). ([#24108](https://github.com/mastra-ai/mastra/pull/24108))

  The Google compatibility layer matched on the `googleVertex` provider prefix and rewrote nullable fields into OpenAPI `nullable: true`, which Claude ignores. Claude on Vertex now uses the Anthropic compatibility layer, so `string | null` parameters keep JSON Schema `type: ['string', 'null']`. Gemini on Vertex is unchanged.

## 1.3.11-alpha.0

### Patch Changes

- Fixed `@mastra/schema-compat/json-to-zod` failing with "jsonSchemaToZod is not a function" when loaded from CommonJS, and generated schemas now use `z.record(z.string(), value)` so JSON Schemas with `additionalProperties` or `patternProperties` validate correctly on Zod v4 before 4.4.0 (including zod@3.25's `zod/v4`). Fixes dataset `addItem` and tool schema conversion crashing on record-shaped schemas. See https://github.com/mastra-ai/mastra/issues/23993 ([#24049](https://github.com/mastra-ai/mastra/pull/24049))

## 1.3.10

### Patch Changes

- Reduced TypeScript memory usage for applications that define many tools with Zod schemas. ([#23677](https://github.com/mastra-ai/mastra/pull/23677))

- Fixed structured output 400s on OpenAI strict endpoints by stripping JSON Schema validation keywords that strict mode rejects. `prepareJsonSchemaForOpenAIStrictMode` now recursively removes these keywords — including inside `$defs`/`definitions` referenced schemas — and folds their intent into each node's `description`, matching how the tool path already degrades constraints. ([#23547](https://github.com/mastra-ai/mastra/pull/23547))

  **Keywords removed**

  - Array: `uniqueItems`, `minItems`, `maxItems`
  - String: `minLength`, `maxLength`, `pattern`, `format`
  - Number: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`
  - Structural (dropped, no useful mapping): `contains`, `minContains`, `maxContains`, `minProperties`, `maxProperties`, `patternProperties`, `unevaluatedItems`, `unevaluatedProperties`
  - Composition/conditional: `allOf` is flattened into the containing node, `oneOf` is converted to the supported `anyOf`, and `not`/`if`/`then`/`else`/`dependentRequired`/`dependentSchemas` are dropped

  Referenced schemas hoisted into `$defs`/`definitions` receive the same required-property, `additionalProperties: false`, and keyword handling as inline schemas.

## 1.3.10-alpha.1

### Patch Changes

- Reduced TypeScript memory usage for applications that define many tools with Zod schemas. ([#23677](https://github.com/mastra-ai/mastra/pull/23677))

## 1.3.10-alpha.0

### Patch Changes

- Fixed structured output 400s on OpenAI strict endpoints by stripping JSON Schema validation keywords that strict mode rejects. `prepareJsonSchemaForOpenAIStrictMode` now recursively removes these keywords — including inside `$defs`/`definitions` referenced schemas — and folds their intent into each node's `description`, matching how the tool path already degrades constraints. ([#23547](https://github.com/mastra-ai/mastra/pull/23547))

  **Keywords removed**

  - Array: `uniqueItems`, `minItems`, `maxItems`
  - String: `minLength`, `maxLength`, `pattern`, `format`
  - Number: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`
  - Structural (dropped, no useful mapping): `contains`, `minContains`, `maxContains`, `minProperties`, `maxProperties`, `patternProperties`, `unevaluatedItems`, `unevaluatedProperties`
  - Composition/conditional: `allOf` is flattened into the containing node, `oneOf` is converted to the supported `anyOf`, and `not`/`if`/`then`/`else`/`dependentRequired`/`dependentSchemas` are dropped

  Referenced schemas hoisted into `$defs`/`definitions` receive the same required-property, `additionalProperties: false`, and keyword handling as inline schemas.

## 1.3.9

### Patch Changes

- Fixed OpenAI tool schema conversion to avoid duplicating nested optional object and array definitions, preventing compatible MCP tools from being rejected. ([#22929](https://github.com/mastra-ai/mastra/pull/22929))

## 1.3.9-alpha.0

### Patch Changes

- Fixed OpenAI tool schema conversion to avoid duplicating nested optional object and array definitions, preventing compatible MCP tools from being rejected. ([#22929](https://github.com/mastra-ai/mastra/pull/22929))

## 1.3.8

### Patch Changes

- Update README to include accurate, up-to-date information ([#22858](https://github.com/mastra-ai/mastra/pull/22858))

- Remove `CHANGELOG.md` from distributed npm files resulting in reduced package size ([#22737](https://github.com/mastra-ai/mastra/pull/22737))

## 1.3.8-alpha.1

### Patch Changes

- Update README to include accurate, up-to-date information ([#22858](https://github.com/mastra-ai/mastra/pull/22858))

## 1.3.8-alpha.0

### Patch Changes

- Remove `CHANGELOG.md` from distributed npm files resulting in reduced package size ([#22737](https://github.com/mastra-ai/mastra/pull/22737))

## 1.3.7

### Patch Changes

- Optional nested JSON Schema properties with multiple types no longer produce exponentially large OpenAI tool payloads. Payload growth now remains linear as these schemas become more deeply nested. ([#21190](https://github.com/mastra-ai/mastra/pull/21190))

## 1.3.7-alpha.0

### Patch Changes

- Optional nested JSON Schema properties with multiple types no longer produce exponentially large OpenAI tool payloads. Payload growth now remains linear as these schemas become more deeply nested. ([#21190](https://github.com/mastra-ai/mastra/pull/21190))

## 1.3.6

### Patch Changes

- Fixed OpenAI structured output requests failing when a schema uses `z.record()`. The OpenAI compatibility layer now removes the `propertyNames` keyword, which OpenAI strict mode does not permit. Requests that used to fail with "Invalid schema ... 'propertyNames' is not permitted" are now accepted. ([#20977](https://github.com/mastra-ai/mastra/pull/20977))

  **Known limitation.** OpenAI strict mode cannot express an open-ended map. A `z.record()` field is still sent as a plain object with no value schema, so the model is not told what keys or values to produce. Use an explicit `z.object({ ... })` shape when you need the model to fill a map. See [#19273](https://github.com/mastra-ai/mastra/issues/19273).

- Fix supervisor agent tool schemas for Gemini via OpenRouter. Properties with no Gemini-compatible type — most commonly `z.any()`, which serializes to an empty schema — are now rewritten into a permissive `anyOf` instead of being dropped. This resolves the misleading `required[N]: property is not defined` error when using Gemini models through OpenRouter as a supervisor agent (fixes #17325), while keeping fields the model is expected to fill (such as `resumeData` for tool suspend/resume) present in the tool contract. ([#17386](https://github.com/mastra-ai/mastra/pull/17386))

- Fixed Zod v3 schema conversion for CommonJS consumers. ([#21147](https://github.com/mastra-ai/mastra/pull/21147))

- Fixed tool execute-time input validation for Zod tools on Anthropic Claude 3.5 Haiku. The compat layer now skips string min/max checks that were removed from the model-facing JSON Schema, while preserving refinements, defaults, and other validation semantics. ([#19701](https://github.com/mastra-ai/mastra/pull/19701))

## 1.3.6-alpha.3

### Patch Changes

- Fixed Zod v3 schema conversion for CommonJS consumers. ([#21147](https://github.com/mastra-ai/mastra/pull/21147))

## 1.3.6-alpha.2

### Patch Changes

- Fixed OpenAI structured output requests failing when a schema uses `z.record()`. The OpenAI compatibility layer now removes the `propertyNames` keyword, which OpenAI strict mode does not permit. Requests that used to fail with "Invalid schema ... 'propertyNames' is not permitted" are now accepted. ([#20977](https://github.com/mastra-ai/mastra/pull/20977))

  **Known limitation.** OpenAI strict mode cannot express an open-ended map. A `z.record()` field is still sent as a plain object with no value schema, so the model is not told what keys or values to produce. Use an explicit `z.object({ ... })` shape when you need the model to fill a map. See [#19273](https://github.com/mastra-ai/mastra/issues/19273).

## 1.3.6-alpha.1

### Patch Changes

- Fixed tool execute-time input validation for Zod tools on Anthropic Claude 3.5 Haiku. The compat layer now skips string min/max checks that were removed from the model-facing JSON Schema, while preserving refinements, defaults, and other validation semantics. ([#19701](https://github.com/mastra-ai/mastra/pull/19701))

## 1.3.6-alpha.0

### Patch Changes

- Fix supervisor agent tool schemas for Gemini via OpenRouter. Properties with no Gemini-compatible type — most commonly `z.any()`, which serializes to an empty schema — are now rewritten into a permissive `anyOf` instead of being dropped. This resolves the misleading `required[N]: property is not defined` error when using Gemini models through OpenRouter as a supervisor agent (fixes #17325), while keeping fields the model is expected to fill (such as `resumeData` for tool suspend/resume) present in the tool contract. ([#17386](https://github.com/mastra-ai/mastra/pull/17386))

## 1.3.5

### Patch Changes

- Fixed Claude requests failing when tool inputs use a top-level union of object schemas. ([#20724](https://github.com/mastra-ai/mastra/pull/20724))

## 1.3.5-alpha.0

### Patch Changes

- Fixed Claude requests failing when tool inputs use a top-level union of object schemas. ([#20724](https://github.com/mastra-ai/mastra/pull/20724))

## 1.3.4

### Patch Changes

- test(schema-compat): fix 'successful' typo in provider e2e test descriptions ([#19167](https://github.com/mastra-ai/mastra/pull/19167))

- Fixed a crash when converting Zod v4 schemas containing `z.record(...)` through `applyCompatLayer` with any provider compat layer attached (e.g. `GoogleSchemaCompatLayer`, `OpenAISchemaCompatLayer`). ([#17052](https://github.com/mastra-ai/mastra/pull/17052))

  The record patch is now applied in `toStandardSchema` before the `StandardSchemaWithJSON` short-circuit, so it covers Zod >= 4.2 (which natively exposes `~standard.jsonSchema` and bypasses the Zod v4 adapter) as well as older Zod v4 versions that go through the adapter. Affects Zod 4.0.0–4.3.x; the underlying `z.record()` bug is fixed upstream in Zod 4.4.0.

  Fixes [#17051](https://github.com/mastra-ai/mastra/issues/17051).

- Fixed Meta (Llama) and DeepSeek schemas leaking raw number bounds to the model. A field like `z.number().int()` was sent to the model with bogus `minimum: -9007199254740991` / `maximum: 9007199254740991` values, and `z.number().min(1).max(50)` leaked `minimum`/`maximum` keywords, even though OpenAI, Google, and Anthropic already strip these. Numeric constraints are now moved into the field description for Meta and DeepSeek too, matching the other providers. ([#19073](https://github.com/mastra-ai/mastra/pull/19073))

  **Before** (Meta/DeepSeek, `z.object({ age: z.number().min(0).max(120) })`):

  ```json
  { "age": { "type": "number", "minimum": 0, "maximum": 120 } }
  ```

  **After**:

  ```json
  { "age": { "type": "number", "description": "constraints: greater than or equal to 0, lower than or equal to 120" } }
  ```

  Closes #19072.

## 1.3.4-alpha.2

### Patch Changes

- Fixed a crash when converting Zod v4 schemas containing `z.record(...)` through `applyCompatLayer` with any provider compat layer attached (e.g. `GoogleSchemaCompatLayer`, `OpenAISchemaCompatLayer`). ([#17052](https://github.com/mastra-ai/mastra/pull/17052))

  The record patch is now applied in `toStandardSchema` before the `StandardSchemaWithJSON` short-circuit, so it covers Zod >= 4.2 (which natively exposes `~standard.jsonSchema` and bypasses the Zod v4 adapter) as well as older Zod v4 versions that go through the adapter. Affects Zod 4.0.0–4.3.x; the underlying `z.record()` bug is fixed upstream in Zod 4.4.0.

  Fixes [#17051](https://github.com/mastra-ai/mastra/issues/17051).

## 1.3.4-alpha.1

### Patch Changes

- test(schema-compat): fix 'successful' typo in provider e2e test descriptions ([#19167](https://github.com/mastra-ai/mastra/pull/19167))

## 1.3.4-alpha.0

### Patch Changes

- Fixed Meta (Llama) and DeepSeek schemas leaking raw number bounds to the model. A field like `z.number().int()` was sent to the model with bogus `minimum: -9007199254740991` / `maximum: 9007199254740991` values, and `z.number().min(1).max(50)` leaked `minimum`/`maximum` keywords, even though OpenAI, Google, and Anthropic already strip these. Numeric constraints are now moved into the field description for Meta and DeepSeek too, matching the other providers. ([#19073](https://github.com/mastra-ai/mastra/pull/19073))

  **Before** (Meta/DeepSeek, `z.object({ age: z.number().min(0).max(120) })`):

  ```json
  { "age": { "type": "number", "minimum": 0, "maximum": 120 } }
  ```

  **After**:

  ```json
  { "age": { "type": "number", "description": "constraints: greater than or equal to 0, lower than or equal to 120" } }
  ```

  Closes #19072.

## 1.3.3

### Patch Changes

- Fix the Zod v4 nullable and optional handlers gating on the wrapper type instead of the wrapped inner type. They checked `value.constructor.name` (always `"ZodNullable"`/`"ZodOptional"`), so the inner type was always processed. A nullable/optional wrapping an unsupported inner type (such as a tuple) is now passed through unchanged, matching the v3 handler, instead of being processed and rejected. Closes #18687. ([#18688](https://github.com/mastra-ai/mastra/pull/18688))

## 1.3.3-alpha.0

### Patch Changes

- Fix the Zod v4 nullable and optional handlers gating on the wrapper type instead of the wrapped inner type. They checked `value.constructor.name` (always `"ZodNullable"`/`"ZodOptional"`), so the inner type was always processed. A nullable/optional wrapping an unsupported inner type (such as a tuple) is now passed through unchanged, matching the v3 handler, instead of being processed and rejected. Closes #18687. ([#18688](https://github.com/mastra-ai/mastra/pull/18688))

## 1.3.2

### Patch Changes

- Fix the Zod v4 string handler silently dropping unrecognized `string_format` checks. Formats without a textual description (such as `ipv4`, `ipv6`, `datetime`, `date`, `time`, `base64`, `cuid2`, `ulid`, `nanoid`, `jwt`) are now preserved as validation instead of being removed, so schemas using them keep rejecting invalid input. Closes #18634. ([#18673](https://github.com/mastra-ai/mastra/pull/18673))

- Fix inverted date constraint descriptions in the Zod v4 schema handler. `z.date().min()` and `z.date().max()` were described with their bounds swapped (a lower bound was labelled "older than" and an upper bound "newer than"), so the schema sent to the model stated the opposite and impossible constraint. The handler now matches Zod semantics and the existing v3 handler. Closes #18581. ([#18582](https://github.com/mastra-ai/mastra/pull/18582))

- Fixed 'Type instantiation is excessively deep' (TS2589) errors that occurred when defining workflows with Zod schemas. Workflow and step type inference is now significantly faster and no longer causes TypeScript to crash or report depth errors. ([#18608](https://github.com/mastra-ai/mastra/pull/18608))

## 1.3.2-alpha.1

### Patch Changes

- Fix the Zod v4 string handler silently dropping unrecognized `string_format` checks. Formats without a textual description (such as `ipv4`, `ipv6`, `datetime`, `date`, `time`, `base64`, `cuid2`, `ulid`, `nanoid`, `jwt`) are now preserved as validation instead of being removed, so schemas using them keep rejecting invalid input. Closes #18634. ([#18673](https://github.com/mastra-ai/mastra/pull/18673))

## 1.3.2-alpha.0

### Patch Changes

- Fix inverted date constraint descriptions in the Zod v4 schema handler. `z.date().min()` and `z.date().max()` were described with their bounds swapped (a lower bound was labelled "older than" and an upper bound "newer than"), so the schema sent to the model stated the opposite and impossible constraint. The handler now matches Zod semantics and the existing v3 handler. Closes #18581. ([#18582](https://github.com/mastra-ai/mastra/pull/18582))

- Fixed 'Type instantiation is excessively deep' (TS2589) errors that occurred when defining workflows with Zod schemas. Workflow and step type inference is now significantly faster and no longer causes TypeScript to crash or report depth errors. ([#18608](https://github.com/mastra-ai/mastra/pull/18608))

## 1.3.1

### Patch Changes

- Fixed createTool type error when passing jsonSchema() or a Schema object from @ai-sdk/provider-utils as inputSchema — no more cast needed ([#17435](https://github.com/mastra-ai/mastra/pull/17435))

## 1.3.1-alpha.0

### Patch Changes

- Fixed createTool type error when passing jsonSchema() or a Schema object from @ai-sdk/provider-utils as inputSchema — no more cast needed ([#17435](https://github.com/mastra-ai/mastra/pull/17435))

## 1.3.0

### Minor Changes

- Random bump ([#18178](https://github.com/mastra-ai/mastra/pull/18178))

## 1.3.0-alpha.0

### Minor Changes

- Random bump ([#18178](https://github.com/mastra-ai/mastra/pull/18178))

## 1.2.14

### Patch Changes

- Security remediation for the 2026-06-17 "easy-day-js" supply-chain incident. Patch bump to publish clean versions and move the `latest` dist-tag forward, superseding the compromised versions that declared the malicious `easy-day-js` dependency. ([#18056](https://github.com/mastra-ai/mastra/pull/18056))

## 1.2.14-alpha.0

### Patch Changes

- Security remediation for the 2026-06-17 "easy-day-js" supply-chain incident. Patch bump to publish clean versions and move the `latest` dist-tag forward, superseding the compromised versions that declared the malicious `easy-day-js` dependency. ([#18056](https://github.com/mastra-ai/mastra/pull/18056))

## 1.2.12

### Patch Changes

- Fixed schema compatibility type declarations so JSON Schema types are bundled correctly. ([#17877](https://github.com/mastra-ai/mastra/pull/17877))

## 1.2.11

### Patch Changes

- Fixed Gemini REST tool calls failing for `z.discriminatedUnion`, `z.lazy`, and `z.tuple` inputs. `GoogleSchemaCompatLayer` now rewrites JSON Schema 2020-12 keywords into the OpenAPI 3.0 Schema Object subset that Gemini expects: `oneOf` → `anyOf`, `const` → `enum`, tuple `items: [array]` → `items: { anyOf: [...] }`, nullable `anyOf` collapse, `$ref` inlining with recursive schema support, and stripping of `$schema`/`additionalProperties`/`propertyNames`. Fixes #17057. ([#17179](https://github.com/mastra-ai/mastra/pull/17179))

- Fixed Zod 4 schemas with `.transform()` producing the wrong JSON Schema for structured output and tool calling. The generated schema now describes the pre-transform input the model must produce instead of the post-transform output, so a field like `z.string().transform(JSON.parse)` is advertised as a `string` rather than `string | number | boolean | null`. ([#17357](https://github.com/mastra-ai/mastra/pull/17357))

## 1.2.11-alpha.0

### Patch Changes

- Fixed Gemini REST tool calls failing for `z.discriminatedUnion`, `z.lazy`, and `z.tuple` inputs. `GoogleSchemaCompatLayer` now rewrites JSON Schema 2020-12 keywords into the OpenAPI 3.0 Schema Object subset that Gemini expects: `oneOf` → `anyOf`, `const` → `enum`, tuple `items: [array]` → `items: { anyOf: [...] }`, nullable `anyOf` collapse, `$ref` inlining with recursive schema support, and stripping of `$schema`/`additionalProperties`/`propertyNames`. Fixes #17057. ([#17179](https://github.com/mastra-ai/mastra/pull/17179))

- Fixed Zod 4 schemas with `.transform()` producing the wrong JSON Schema for structured output and tool calling. The generated schema now describes the pre-transform input the model must produce instead of the post-transform output, so a field like `z.string().transform(JSON.parse)` is advertised as a `string` rather than `string | number | boolean | null`. ([#17357](https://github.com/mastra-ai/mastra/pull/17357))

## 1.2.10

### Patch Changes

- Fixed Google-compatible schema conversion so Gemini accepts broad nullable tool parameters. ([#16129](https://github.com/mastra-ai/mastra/pull/16129))

## 1.2.10-alpha.0

### Patch Changes

- Fixed Google-compatible schema conversion so Gemini accepts broad nullable tool parameters. ([#16129](https://github.com/mastra-ai/mastra/pull/16129))

## 1.2.9

### Patch Changes

- Fixed MCP tool validation failures when tools use JSON Schema draft 2020-12. Tools from providers like Firecrawl that declare `$schema: "https://json-schema.org/draft/2020-12/schema"` now validate correctly instead of throwing "no schema with key or ref" errors. ([#14530](https://github.com/mastra-ai/mastra/pull/14530))

- Fixed MCP tools with recursive JSON Schema refs so they stay serializable when loaded. ([#15400](https://github.com/mastra-ai/mastra/pull/15400))

## 1.2.9-alpha.1

### Patch Changes

- Fixed MCP tool validation failures when tools use JSON Schema draft 2020-12. Tools from providers like Firecrawl that declare `$schema: "https://json-schema.org/draft/2020-12/schema"` now validate correctly instead of throwing "no schema with key or ref" errors. ([#14530](https://github.com/mastra-ai/mastra/pull/14530))

## 1.2.9-alpha.0

### Patch Changes

- Fixed MCP tools with recursive JSON Schema refs so they stay serializable when loaded. ([#15400](https://github.com/mastra-ai/mastra/pull/15400))

## 1.2.8

### Patch Changes

- --- ([#14624](https://github.com/mastra-ai/mastra/pull/14624))
  `@mastra/schema-compat`: patch

  ***

  Improved provider schema compatibility for structured outputs and tool calls.
  Fixed validation for optional, nullable, and defaulted fields, and for ISO date strings returned for date fields.

## 1.2.8-alpha.0

### Patch Changes

- --- ([#14624](https://github.com/mastra-ai/mastra/pull/14624))
  `@mastra/schema-compat`: patch

  ***

  Improved provider schema compatibility for structured outputs and tool calls.
  Fixed validation for optional, nullable, and defaulted fields, and for ISO date strings returned for date fields.

## 1.2.7

### Patch Changes

- Fixed schema-compat ESM imports for Zod JSON Schema helpers. ([#14617](https://github.com/mastra-ai/mastra/pull/14617))

  @mastra/schema-compat no longer uses createRequire in its Zod v4 adapter or runtime eval tests, which avoids createRequire-related ESM issues while preserving support for zod/v3 and zod/v4.

- Fix Zod v3 and Zod v4 compatibility across public structured-output APIs. ([#14464](https://github.com/mastra-ai/mastra/pull/14464))

  Mastra agent and client APIs accept schemas from either `zod/v3` or `zod/v4`, matching the documented peer dependency range and preserving TypeScript compatibility for both Zod versions.

## 1.2.7-alpha.1

### Patch Changes

- Fixed schema-compat ESM imports for Zod JSON Schema helpers. ([#14617](https://github.com/mastra-ai/mastra/pull/14617))

  @mastra/schema-compat no longer uses createRequire in its Zod v4 adapter or runtime eval tests, which avoids createRequire-related ESM issues while preserving support for zod/v3 and zod/v4.

## 1.2.7-alpha.0

### Patch Changes

- Fix Zod v3 and Zod v4 compatibility across public structured-output APIs. ([#14464](https://github.com/mastra-ai/mastra/pull/14464))

  Mastra agent and client APIs accept schemas from either `zod/v3` or `zod/v4`, matching the documented peer dependency range and preserving TypeScript compatibility for both Zod versions.

## 1.2.6

### Patch Changes

- fix(schema-compat): map Mastra draft target names to Zod v4 format ([#14401](https://github.com/mastra-ai/mastra/pull/14401))

  Zod v4's `z.toJSONSchema()` expects `"draft-7"` / `"draft-4"` while
  Mastra uses `"draft-07"` / `"draft-04"`. The mismatch caused repeated
  `Invalid target: draft-07` console warnings and suppressed the `$schema`
  field in generated JSON Schemas.

  Adds `ZOD_V4_TARGET_MAP` in the zod-v4 adapter to translate target names
  before calling `z.toJSONSchema()`. `"draft-2020-12"` is unchanged as both
  sides already agree on that name.

  Fixes `#14399`

- Add support for `draft-2020-12` and `draft-04` JSON Schema targets in the Zod v3 adapter, and fix the `toJSONSchema` target mapping to properly translate all `zod-to-json-schema` target names (like `openApi3`) to standard-schema target names. Fixes "Unsupported JSON Schema target" errors when serializing tool schemas. ([#14471](https://github.com/mastra-ai/mastra/pull/14471))

## 1.2.6-alpha.1

### Patch Changes

- Add support for `draft-2020-12` and `draft-04` JSON Schema targets in the Zod v3 adapter, and fix the `toJSONSchema` target mapping to properly translate all `zod-to-json-schema` target names (like `openApi3`) to standard-schema target names. Fixes "Unsupported JSON Schema target" errors when serializing tool schemas. ([#14471](https://github.com/mastra-ai/mastra/pull/14471))

## 1.2.6-alpha.0

### Patch Changes

- fix(schema-compat): map Mastra draft target names to Zod v4 format ([#14401](https://github.com/mastra-ai/mastra/pull/14401))

  Zod v4's `z.toJSONSchema()` expects `"draft-7"` / `"draft-4"` while
  Mastra uses `"draft-07"` / `"draft-04"`. The mismatch caused repeated
  `Invalid target: draft-07` console warnings and suppressed the `$schema`
  field in generated JSON Schemas.

  Adds `ZOD_V4_TARGET_MAP` in the zod-v4 adapter to translate target names
  before calling `z.toJSONSchema()`. `"draft-2020-12"` is unchanged as both
  sides already agree on that name.

  Fixes `#14399`

## 1.2.5

### Patch Changes

- Added ZodIntersection support so that MCP tools using allOf in their JSON Schema no longer throw 'does not support zod type: ZodIntersection'. Intersection types are flattened and merged into a single object schema across all provider compatibility layers (Anthropic, Google, OpenAI, OpenAI Reasoning, DeepSeek, Meta). ([#14255](https://github.com/mastra-ai/mastra/pull/14255))

## 1.2.5-alpha.0

### Patch Changes

- Added ZodIntersection support so that MCP tools using allOf in their JSON Schema no longer throw 'does not support zod type: ZodIntersection'. Intersection types are flattened and merged into a single object schema across all provider compatibility layers (Anthropic, Google, OpenAI, OpenAI Reasoning, DeepSeek, Meta). ([#14255](https://github.com/mastra-ai/mastra/pull/14255))

## 1.2.4

### Patch Changes

- Lazily load createRequire to fix 'Uncaught (in promise) TypeError: lzt.createRequire is not a function' error ([#14275](https://github.com/mastra-ai/mastra/pull/14275))

## 1.2.4-alpha.0

### Patch Changes

- Lazily load createRequire to fix 'Uncaught (in promise) TypeError: lzt.createRequire is not a function' error ([#14275](https://github.com/mastra-ai/mastra/pull/14275))

## 1.2.3

### Patch Changes

- Fixed "Dynamic require of zod/v4 is not supported" error when schema-compat is consumed by ESM bundles (e.g. via npx mastracode). The dynamic require fallback was incorrectly selecting esbuild's require shim instead of Node.js createRequire. ([#14268](https://github.com/mastra-ai/mastra/pull/14268))

## 1.2.2

### Patch Changes

- `@mastra/schema-compat`: patch ([#14195](https://github.com/mastra-ai/mastra/pull/14195))

  Fixed published `@mastra/schema-compat` types so AI SDK v5 schemas resolve correctly for consumers

- Fixed false `z.toJSONSchema is not available` errors for compatible Zod versions. ([#14264](https://github.com/mastra-ai/mastra/pull/14264))

  **What changed**
  - Improved Zod schema conversion detection so JSON Schema generation works more reliably across different runtime setups.

## 1.2.2-alpha.0

### Patch Changes

- `@mastra/schema-compat`: patch ([#14195](https://github.com/mastra-ai/mastra/pull/14195))

  Fixed published `@mastra/schema-compat` types so AI SDK v5 schemas resolve correctly for consumers

- Fixed false `z.toJSONSchema is not available` errors for compatible Zod versions. ([#14264](https://github.com/mastra-ai/mastra/pull/14264))

  **What changed**
  - Improved Zod schema conversion detection so JSON Schema generation works more reliably across different runtime setups.

## 1.2.1

### Patch Changes

- dependencies updates: ([#14119](https://github.com/mastra-ai/mastra/pull/14119))
  - Updated dependency [`zod-from-json-schema@^0.5.2` ↗︎](https://www.npmjs.com/package/zod-from-json-schema/v/0.5.2) (from `^0.5.0`, in `dependencies`)

- Fixed Zod v4 schema conversion when `zod/v4` compat layer from Zod 3.25.x is used. Schemas like `ask_user` and other harness tools were not being properly converted to JSON Schema when `~standard.jsonSchema` was absent, causing `type: "None"` errors from the Anthropic API. ([#14157](https://github.com/mastra-ai/mastra/pull/14157))

## 1.2.1-alpha.1

### Patch Changes

- dependencies updates: ([#14119](https://github.com/mastra-ai/mastra/pull/14119))
  - Updated dependency [`zod-from-json-schema@^0.5.2` ↗︎](https://www.npmjs.com/package/zod-from-json-schema/v/0.5.2) (from `^0.5.0`, in `dependencies`)

## 1.2.1-alpha.0

### Patch Changes

- Fixed Zod v4 schema conversion when `zod/v4` compat layer from Zod 3.25.x is used. Schemas like `ask_user` and other harness tools were not being properly converted to JSON Schema when `~standard.jsonSchema` was absent, causing `type: "None"` errors from the Anthropic API. ([#14157](https://github.com/mastra-ai/mastra/pull/14157))

## 1.2.0

### Minor Changes

- Add Zod v4 and Standard Schema support ([#12238](https://github.com/mastra-ai/mastra/pull/12238))

  ## Zod v4 Breaking Changes
  - Fix all `z.record()` calls to use 2-argument form (key + value schema) as required by Zod v4
  - Update `ZodError.errors` to `ZodError.issues` (Zod v4 API change)
  - Update `@ai-sdk/provider` versions for Zod v4 compatibility

  ## Standard Schema Integration
  - Add `packages/core/src/schema/` module that re-exports from `@mastra/schema-compat`
  - Migrate codebase to use `PublicSchema` type for schema parameters
  - Use `toStandardSchema()` for normalizing schemas across Zod v3, Zod v4, AI SDK Schema, and JSON Schema
  - Use `standardSchemaToJSONSchema()` for JSON Schema conversion

  ## Schema Compatibility (@mastra/schema-compat)
  - Add new adapter exports: `@mastra/schema-compat/adapters/ai-sdk`, `@mastra/schema-compat/adapters/zod-v3`, `@mastra/schema-compat/adapters/json-schema`
  - Enhance test coverage with separate v3 and v4 test suites
  - Improve zod-to-json conversion with `unrepresentable: 'any'` support

  ## TypeScript Fixes
  - Resolve deep instantiation errors in client-js and model.ts
  - Add proper type assertions where Zod v4 inference differs

  **BREAKING CHANGE**: Minimum Zod version is now `^3.25.0` for v3 compatibility or `^4.0.0` for v4

### Patch Changes

- Fixed Gemini supervisor agent tool calls failing with `INVALID_ARGUMENT` when delegated tool schemas include nullable fields. Fixes `#13988`. ([#14012](https://github.com/mastra-ai/mastra/pull/14012))

- Fixed OpenAI and OpenAI Reasoning compat layers to ensure all properties appear in the JSON Schema required array when using processToJSONSchema. This prevents OpenAI strict mode rejections for schemas with optional, default, or nullish fields. (Fixes #12284) ([#13695](https://github.com/mastra-ai/mastra/pull/13695))

## 1.2.0-alpha.0

### Minor Changes

- Add Zod v4 and Standard Schema support ([#12238](https://github.com/mastra-ai/mastra/pull/12238))

  ## Zod v4 Breaking Changes
  - Fix all `z.record()` calls to use 2-argument form (key + value schema) as required by Zod v4
  - Update `ZodError.errors` to `ZodError.issues` (Zod v4 API change)
  - Update `@ai-sdk/provider` versions for Zod v4 compatibility

  ## Standard Schema Integration
  - Add `packages/core/src/schema/` module that re-exports from `@mastra/schema-compat`
  - Migrate codebase to use `PublicSchema` type for schema parameters
  - Use `toStandardSchema()` for normalizing schemas across Zod v3, Zod v4, AI SDK Schema, and JSON Schema
  - Use `standardSchemaToJSONSchema()` for JSON Schema conversion

  ## Schema Compatibility (@mastra/schema-compat)
  - Add new adapter exports: `@mastra/schema-compat/adapters/ai-sdk`, `@mastra/schema-compat/adapters/zod-v3`, `@mastra/schema-compat/adapters/json-schema`
  - Enhance test coverage with separate v3 and v4 test suites
  - Improve zod-to-json conversion with `unrepresentable: 'any'` support

  ## TypeScript Fixes
  - Resolve deep instantiation errors in client-js and model.ts
  - Add proper type assertions where Zod v4 inference differs

  **BREAKING CHANGE**: Minimum Zod version is now `^3.25.0` for v3 compatibility or `^4.0.0` for v4

### Patch Changes

- Fixed Gemini supervisor agent tool calls failing with `INVALID_ARGUMENT` when delegated tool schemas include nullable fields. Fixes `#13988`. ([#14012](https://github.com/mastra-ai/mastra/pull/14012))

- Fixed OpenAI and OpenAI Reasoning compat layers to ensure all properties appear in the JSON Schema required array when using processToJSONSchema. This prevents OpenAI strict mode rejections for schemas with optional, default, or nullish fields. (Fixes #12284) ([#13695](https://github.com/mastra-ai/mastra/pull/13695))

## 1.1.3

### Patch Changes

- Fix `ZodNull` throwing "does not support zod type: ZodNull" for Anthropic and OpenAI reasoning models. MCP tools with nullable properties in their JSON Schema produce `z.null()` which was unhandled by these provider compat layers. ([#13496](https://github.com/mastra-ai/mastra/pull/13496))

## 1.1.3-alpha.0

### Patch Changes

- Fix `ZodNull` throwing "does not support zod type: ZodNull" for Anthropic and OpenAI reasoning models. MCP tools with nullable properties in their JSON Schema produce `z.null()` which was unhandled by these provider compat layers. ([#13496](https://github.com/mastra-ai/mastra/pull/13496))

## 1.1.2

### Patch Changes

- Fixed Groq provider not receiving schema compatibility transformations, which caused HTTP 400 errors when AI models omitted optional parameters from workspace tool calls (e.g. list_files). Groq now correctly gets the same optional-to-nullable schema handling as OpenAI. ([#13303](https://github.com/mastra-ai/mastra/pull/13303))

## 1.1.2-alpha.0

### Patch Changes

- Fixed Groq provider not receiving schema compatibility transformations, which caused HTTP 400 errors when AI models omitted optional parameters from workspace tool calls (e.g. list_files). Groq now correctly gets the same optional-to-nullable schema handling as OpenAI. ([#13303](https://github.com/mastra-ai/mastra/pull/13303))

## 1.1.1

### Patch Changes

- fix(schema-compat): fix zodToJsonSchema routing for v3/v4 Zod schemas ([#13253](https://github.com/mastra-ai/mastra/pull/13253))

  The `zodToJsonSchema` function now reliably detects and routes Zod v3 vs v4 schemas regardless of which version the ambient `zod` import resolves to. Previously, the detection relied on checking `'toJSONSchema' in z` against the ambient `z` import, which could resolve to either v3 or v4 depending on the environment (monorepo vs global install). This caused v3 schemas to be passed to v4's `toJSONSchema()` (crashing with "Cannot read properties of undefined (reading 'def')") or v4 schemas to be passed to the v3 converter (producing schemas missing the `type` field).

  The fix explicitly imports `z as zV4` from `zod/v4` and routes based on the schema's own `_zod` property, making the behavior environment-independent.

  Also migrates all mastracode tool files from `zod/v3` to `zod` imports now that the schema-compat fix supports both versions correctly.

## 1.1.1-alpha.0

### Patch Changes

- fix(schema-compat): fix zodToJsonSchema routing for v3/v4 Zod schemas ([#13253](https://github.com/mastra-ai/mastra/pull/13253))

  The `zodToJsonSchema` function now reliably detects and routes Zod v3 vs v4 schemas regardless of which version the ambient `zod` import resolves to. Previously, the detection relied on checking `'toJSONSchema' in z` against the ambient `z` import, which could resolve to either v3 or v4 depending on the environment (monorepo vs global install). This caused v3 schemas to be passed to v4's `toJSONSchema()` (crashing with "Cannot read properties of undefined (reading 'def')") or v4 schemas to be passed to the v3 converter (producing schemas missing the `type` field).

  The fix explicitly imports `z as zV4` from `zod/v4` and routes based on the schema's own `_zod` property, making the behavior environment-independent.

  Also migrates all mastracode tool files from `zod/v3` to `zod` imports now that the schema-compat fix supports both versions correctly.

## 1.1.0

### Minor Changes

- Added [Standard Schema](https://github.com/standard-schema/standard-schema) support to `@mastra/schema-compat`. This enables interoperability with any schema library that implements the Standard Schema specification. ([#12527](https://github.com/mastra-ai/mastra/pull/12527))

  **New exports:**
  - `toStandardSchema()` - Convert Zod, JSON Schema, or AI SDK schemas to Standard Schema format
  - `StandardSchemaWithJSON` - Type for schemas implementing both validation and JSON Schema conversion
  - `InferInput`, `InferOutput` - Utility types for type inference

  **Example usage:**

  ```typescript
  import { toStandardSchema } from '@mastra/schema-compat/schema';
  import { z } from 'zod';

  // Convert a Zod schema to Standard Schema
  const zodSchema = z.object({ name: z.string(), age: z.number() });
  const standardSchema = toStandardSchema(zodSchema);

  // Use validation
  const result = standardSchema['~standard'].validate({ name: 'John', age: 30 });

  // Get JSON Schema
  const jsonSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });
  ```

## 1.1.0-alpha.0

### Minor Changes

- Added [Standard Schema](https://github.com/standard-schema/standard-schema) support to `@mastra/schema-compat`. This enables interoperability with any schema library that implements the Standard Schema specification. ([#12527](https://github.com/mastra-ai/mastra/pull/12527))

  **New exports:**
  - `toStandardSchema()` - Convert Zod, JSON Schema, or AI SDK schemas to Standard Schema format
  - `StandardSchemaWithJSON` - Type for schemas implementing both validation and JSON Schema conversion
  - `InferInput`, `InferOutput` - Utility types for type inference

  **Example usage:**

  ```typescript
  import { toStandardSchema } from '@mastra/schema-compat/schema';
  import { z } from 'zod';

  // Convert a Zod schema to Standard Schema
  const zodSchema = z.object({ name: z.string(), age: z.number() });
  const standardSchema = toStandardSchema(zodSchema);

  // Use validation
  const result = standardSchema['~standard'].validate({ name: 'John', age: 30 });

  // Get JSON Schema
  const jsonSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });
  ```

## 1.0.0

### Major Changes

- Bump minimum required Node.js version to 22.13.0 ([#9706](https://github.com/mastra-ai/mastra/pull/9706))

- Mark as stable ([`83d5942`](https://github.com/mastra-ai/mastra/commit/83d5942669ce7bba4a6ca4fd4da697a10eb5ebdc))

### Patch Changes

- Fix Zod v4 toJSONSchema bug with z.record() single-argument form ([#9265](https://github.com/mastra-ai/mastra/pull/9265))

  Zod v4 has a bug in the single-argument form of `z.record(valueSchema)` where it incorrectly assigns the value schema to `keyType` instead of `valueType`, leaving `valueType` undefined. This causes `toJSONSchema()` to throw "Cannot read properties of undefined (reading '\_zod')" when processing schemas containing `z.record()` fields.

  This fix patches affected schemas before conversion by detecting records with missing `valueType` and correctly assigning the schema to `valueType` while setting `keyType` to `z.string()` (the default). The patch recursively handles nested schemas including those wrapped in `.optional()`, `.nullable()`, arrays, unions, and objects.

- Embed AI types to fix peerdeps mismatches ([`9650cce`](https://github.com/mastra-ai/mastra/commit/9650cce52a1d917ff9114653398e2a0f5c3ba808))

- Fixed agent network mode failing with "Cannot read properties of undefined" error when tools or workflows don't have an `inputSchema` defined. ([#12063](https://github.com/mastra-ai/mastra/pull/12063))
  - **@mastra/core:** Fixed `getRoutingAgent()` to handle tools and workflows without `inputSchema` by providing a default empty schema fallback.
  - **@mastra/schema-compat:** Fixed Zod v4 optional/nullable fields producing invalid JSON schema for OpenAI structured outputs. OpenAI now correctly receives `type: ["string", "null"]` instead of `anyOf` patterns that were rejected with "must have a 'type' key" error.

- Fixed OpenAI schema validation error when using passthrough schemas with tools like `vectorQueryTool`. ([#11846](https://github.com/mastra-ai/mastra/pull/11846))

  **What was happening:** Tools using `.passthrough()` or `z.looseObject()` schemas (like the RAG `vectorQueryTool`) would fail with OpenAI models, returning the error: "Invalid schema for function: In context=('additionalProperties',), schema must have a 'type' key."

  **What changed:** The OpenAI schema compatibility layer now converts passthrough schemas to strict object schemas, producing valid `additionalProperties: false` instead of the invalid empty object `{}` that Zod v4 generates.

  Fixes #11823

- Fixed "Transforms cannot be represented in JSON Schema" error when using Zod v4 with structuredOutput ([#11466](https://github.com/mastra-ai/mastra/pull/11466))

  When using schemas with `.optional()`, `.nullable()`, `.default()`, or `.nullish().default("")` patterns with `structuredOutput` and Zod v4, users would encounter an error because OpenAI schema compatibility layer adds transforms that Zod v4's native `toJSONSchema()` cannot handle.

  The fix uses Mastra's transform-safe `zodToJsonSchema` function which gracefully handles transforms by using the `unrepresentable: 'any'` option.

  Also exported `isZodType` utility from `@mastra/schema-compat` and updated it to detect both Zod v3 (`_def`) and Zod v4 (`_zod`) schemas.

- Improved reliability of string field types in tool schema compatibility ([#9266](https://github.com/mastra-ai/mastra/pull/9266))

- Fix OpenAI structured output compatibility for fields with `.default()` values ([#11434](https://github.com/mastra-ai/mastra/pull/11434))

  When using Zod schemas with `.default()` fields (e.g., `z.number().default(1)`), OpenAI's structured output API was failing with errors like `Missing '<field>' in required`. This happened because `zod-to-json-schema` doesn't include fields with defaults in the `required` array, but OpenAI requires all properties to be required.

  This fix converts `.default()` fields to `.nullable()` with a transform that returns the default value when `null` is received, ensuring compatibility with OpenAI's strict mode while preserving the original default value semantics.

- fix(schema-compat): handle undefined values in optional fields for OpenAI compat layers ([#11469](https://github.com/mastra-ai/mastra/pull/11469))

  When a Zod schema has nested objects with `.partial()`, the optional fields would fail validation with "expected string, received undefined" errors. This occurred because the OpenAI schema compat layer converted `.optional()` to `.nullable()`, which only accepts `null` values, not `undefined`.

  Changed `.nullable()` to `.nullish()` so that optional fields now accept both `null` (when explicitly provided by the LLM) and `undefined` (when fields are omitted entirely).

  Fixes #11457

- Fix discriminatedUnion schema information lost when json schema is converted to zod ([#10500](https://github.com/mastra-ai/mastra/pull/10500))

- Fix oneOf schema conversion generating invalid JavaScript ([#11626](https://github.com/mastra-ai/mastra/pull/11626))

  The upstream json-schema-to-zod library generates TypeScript syntax (`reduce<z.ZodError[]>`) when converting oneOf schemas. This TypeScript generic annotation fails when evaluated at runtime with Function(), causing schema resolution to fail.

  The fix removes TypeScript generic syntax from the generated output, producing valid JavaScript that can be evaluated at runtime. This resolves issues where MCP tools with oneOf in their output schemas would fail validation.

- Fixed OpenAI schema compatibility when using `agent.generate()` or `agent.stream()` with `structuredOutput`. ([#10366](https://github.com/mastra-ai/mastra/pull/10366))

  **Changes**
  - **Automatic transformation**: Zod schemas are now automatically transformed for OpenAI strict mode compatibility when using OpenAI models (including reasoning models like o1, o3, o4)
  - **Optional field handling**: `.optional()` fields are converted to `.nullable()` with a transform that converts `null` → `undefined`, preserving optional semantics while satisfying OpenAI's strict mode requirements
  - **Preserves nullable fields**: Intentionally `.nullable()` fields remain unchanged
  - **Deep transformation**: Handles `.optional()` fields at any nesting level (objects, arrays, unions, etc.)
  - **JSON Schema objects**: Not transformed, only Zod schemas

  **Example**

  ```typescript
  const agent = new Agent({
    name: 'data-extractor',
    model: { provider: 'openai', modelId: 'gpt-4o' },
    instructions: 'Extract user information',
  });

  const schema = z.object({
    name: z.string(),
    age: z.number().optional(),
    deletedAt: z.date().nullable(),
  });

  // Schema is automatically transformed for OpenAI compatibility
  const result = await agent.generate('Extract: John, deleted yesterday', {
    structuredOutput: { schema },
  });

  // Result: { name: 'John', age: undefined, deletedAt: null }
  ```

## 1.0.0-beta.8

### Patch Changes

- Fixed agent network mode failing with "Cannot read properties of undefined" error when tools or workflows don't have an `inputSchema` defined. ([#12063](https://github.com/mastra-ai/mastra/pull/12063))
  - **@mastra/core:** Fixed `getRoutingAgent()` to handle tools and workflows without `inputSchema` by providing a default empty schema fallback.
  - **@mastra/schema-compat:** Fixed Zod v4 optional/nullable fields producing invalid JSON schema for OpenAI structured outputs. OpenAI now correctly receives `type: ["string", "null"]` instead of `anyOf` patterns that were rejected with "must have a 'type' key" error.

## 1.0.0-beta.7

### Patch Changes

- Fixed OpenAI schema validation error when using passthrough schemas with tools like `vectorQueryTool`. ([#11846](https://github.com/mastra-ai/mastra/pull/11846))

  **What was happening:** Tools using `.passthrough()` or `z.looseObject()` schemas (like the RAG `vectorQueryTool`) would fail with OpenAI models, returning the error: "Invalid schema for function: In context=('additionalProperties',), schema must have a 'type' key."

  **What changed:** The OpenAI schema compatibility layer now converts passthrough schemas to strict object schemas, producing valid `additionalProperties: false` instead of the invalid empty object `{}` that Zod v4 generates.

  Fixes #11823

## 1.0.0-beta.6

### Patch Changes

- Fix oneOf schema conversion generating invalid JavaScript ([#11626](https://github.com/mastra-ai/mastra/pull/11626))

  The upstream json-schema-to-zod library generates TypeScript syntax (`reduce<z.ZodError[]>`) when converting oneOf schemas. This TypeScript generic annotation fails when evaluated at runtime with Function(), causing schema resolution to fail.

  The fix removes TypeScript generic syntax from the generated output, producing valid JavaScript that can be evaluated at runtime. This resolves issues where MCP tools with oneOf in their output schemas would fail validation.

## 1.0.0-beta.5

### Patch Changes

- Fixed "Transforms cannot be represented in JSON Schema" error when using Zod v4 with structuredOutput ([#11466](https://github.com/mastra-ai/mastra/pull/11466))

  When using schemas with `.optional()`, `.nullable()`, `.default()`, or `.nullish().default("")` patterns with `structuredOutput` and Zod v4, users would encounter an error because OpenAI schema compatibility layer adds transforms that Zod v4's native `toJSONSchema()` cannot handle.

  The fix uses Mastra's transform-safe `zodToJsonSchema` function which gracefully handles transforms by using the `unrepresentable: 'any'` option.

  Also exported `isZodType` utility from `@mastra/schema-compat` and updated it to detect both Zod v3 (`_def`) and Zod v4 (`_zod`) schemas.

- fix(schema-compat): handle undefined values in optional fields for OpenAI compat layers ([#11469](https://github.com/mastra-ai/mastra/pull/11469))

  When a Zod schema has nested objects with `.partial()`, the optional fields would fail validation with "expected string, received undefined" errors. This occurred because the OpenAI schema compat layer converted `.optional()` to `.nullable()`, which only accepts `null` values, not `undefined`.

  Changed `.nullable()` to `.nullish()` so that optional fields now accept both `null` (when explicitly provided by the LLM) and `undefined` (when fields are omitted entirely).

  Fixes #11457

## 1.0.0-beta.4

### Patch Changes

- Fix OpenAI structured output compatibility for fields with `.default()` values ([#11434](https://github.com/mastra-ai/mastra/pull/11434))

  When using Zod schemas with `.default()` fields (e.g., `z.number().default(1)`), OpenAI's structured output API was failing with errors like `Missing '<field>' in required`. This happened because `zod-to-json-schema` doesn't include fields with defaults in the `required` array, but OpenAI requires all properties to be required.

  This fix converts `.default()` fields to `.nullable()` with a transform that returns the default value when `null` is received, ensuring compatibility with OpenAI's strict mode while preserving the original default value semantics.

## 1.0.0-beta.3

### Patch Changes

- Embed AI types to fix peerdeps mismatches ([`9650cce`](https://github.com/mastra-ai/mastra/commit/9650cce52a1d917ff9114653398e2a0f5c3ba808))

## 1.0.0-beta.2

### Patch Changes

- Fix discriminatedUnion schema information lost when json schema is converted to zod ([#10500](https://github.com/mastra-ai/mastra/pull/10500))

## 1.0.0-beta.1

### Patch Changes

- Fixed OpenAI schema compatibility when using `agent.generate()` or `agent.stream()` with `structuredOutput`. ([#10366](https://github.com/mastra-ai/mastra/pull/10366))

  ## Changes
  - **Automatic transformation**: Zod schemas are now automatically transformed for OpenAI strict mode compatibility when using OpenAI models (including reasoning models like o1, o3, o4)
  - **Optional field handling**: `.optional()` fields are converted to `.nullable()` with a transform that converts `null` → `undefined`, preserving optional semantics while satisfying OpenAI's strict mode requirements
  - **Preserves nullable fields**: Intentionally `.nullable()` fields remain unchanged
  - **Deep transformation**: Handles `.optional()` fields at any nesting level (objects, arrays, unions, etc.)
  - **JSON Schema objects**: Not transformed, only Zod schemas

  ## Example

  ```typescript
  const agent = new Agent({
    name: 'data-extractor',
    model: { provider: 'openai', modelId: 'gpt-4o' },
    instructions: 'Extract user information',
  });

  const schema = z.object({
    name: z.string(),
    age: z.number().optional(),
    deletedAt: z.date().nullable(),
  });

  // Schema is automatically transformed for OpenAI compatibility
  const result = await agent.generate('Extract: John, deleted yesterday', {
    structuredOutput: { schema },
  });

  // Result: { name: 'John', age: undefined, deletedAt: null }
  ```

## 1.0.0-beta.0

### Major Changes

- Bump minimum required Node.js version to 22.13.0 ([#9706](https://github.com/mastra-ai/mastra/pull/9706))

- Mark as stable ([`83d5942`](https://github.com/mastra-ai/mastra/commit/83d5942669ce7bba4a6ca4fd4da697a10eb5ebdc))

### Patch Changes

- Fix Zod v4 toJSONSchema bug with z.record() single-argument form ([#9265](https://github.com/mastra-ai/mastra/pull/9265))

  Zod v4 has a bug in the single-argument form of `z.record(valueSchema)` where it incorrectly assigns the value schema to `keyType` instead of `valueType`, leaving `valueType` undefined. This causes `toJSONSchema()` to throw "Cannot read properties of undefined (reading '\_zod')" when processing schemas containing `z.record()` fields.

  This fix patches affected schemas before conversion by detecting records with missing `valueType` and correctly assigning the schema to `valueType` while setting `keyType` to `z.string()` (the default). The patch recursively handles nested schemas including those wrapped in `.optional()`, `.nullable()`, arrays, unions, and objects.

- Improved reliability of string field types in tool schema compatibility ([#9266](https://github.com/mastra-ai/mastra/pull/9266))

## 0.11.4

### Patch Changes

- Fixes an issue when the OpenAI reasoning schema compatibility layer was calling defaultValue() as a function, which works in Zod v3 but fails in Zod v4 where defaultValue is stored directly as a value. ([#8090](https://github.com/mastra-ai/mastra/pull/8090))

## 0.11.4-alpha.0

### Patch Changes

- Fixes an issue when the OpenAI reasoning schema compatibility layer was calling defaultValue() as a function, which works in Zod v3 but fails in Zod v4 where defaultValue is stored directly as a value. ([#8090](https://github.com/mastra-ai/mastra/pull/8090))

## 0.11.3

### Patch Changes

- Change SchemaCompat zodToJsonSchema ref strategy from none to relative, leading to less schema warnings and smaller converted schema sizes ([#7697](https://github.com/mastra-ai/mastra/pull/7697))

## 0.11.3-alpha.0

### Patch Changes

- Change SchemaCompat zodToJsonSchema ref strategy from none to relative, leading to less schema warnings and smaller converted schema sizes ([#7697](https://github.com/mastra-ai/mastra/pull/7697))

## 0.11.2

### Patch Changes

- ab48c97: dependencies updates:
  - Updated dependency [`zod-to-json-schema@^3.24.6` ↗︎](https://www.npmjs.com/package/zod-to-json-schema/v/3.24.6) (from `^3.24.5`, in `dependencies`)
- 637f323: Fix issue with some compilers and calling zod v4's toJSONSchema function
- de3cbc6: Update the `package.json` file to include additional fields like `repository`, `homepage` or `files`.
- 45e4d39: Try fixing the `Attempted import error: 'z'.'toJSONSchema' is not exported from 'zod'` error by tricking the compiler

## 0.11.2-alpha.3

### Patch Changes

- [#7350](https://github.com/mastra-ai/mastra/pull/7350) [`45e4d39`](https://github.com/mastra-ai/mastra/commit/45e4d391a2a09fc70c48e4d60f505586ada1ba0e) Thanks [@LekoArts](https://github.com/LekoArts)! - Try fixing the `Attempted import error: 'z'.'toJSONSchema' is not exported from 'zod'` error by tricking the compiler

## 0.11.2-alpha.2

### Patch Changes

- [#7343](https://github.com/mastra-ai/mastra/pull/7343) [`de3cbc6`](https://github.com/mastra-ai/mastra/commit/de3cbc61079211431bd30487982ea3653517278e) Thanks [@LekoArts](https://github.com/LekoArts)! - Update the `package.json` file to include additional fields like `repository`, `homepage` or `files`.

## 0.11.2-alpha.1

### Patch Changes

- [#5816](https://github.com/mastra-ai/mastra/pull/5816) [`ab48c97`](https://github.com/mastra-ai/mastra/commit/ab48c979098ea571faf998a55d3a00e7acd7a715) Thanks [@dane-ai-mastra](https://github.com/apps/dane-ai-mastra)! - dependencies updates:
  - Updated dependency [`zod-to-json-schema@^3.24.6` ↗︎](https://www.npmjs.com/package/zod-to-json-schema/v/3.24.6) (from `^3.24.5`, in `dependencies`)

## 0.11.2-alpha.0

### Patch Changes

- [#7121](https://github.com/mastra-ai/mastra/pull/7121) [`637f323`](https://github.com/mastra-ai/mastra/commit/637f32371d79a8f78c52c0d53411af0915fcec67) Thanks [@DanielSLew](https://github.com/DanielSLew)! - Fix issue with some compilers and calling zod v4's toJSONSchema function

## 0.11.1

### Patch Changes

- [`c6113ed`](https://github.com/mastra-ai/mastra/commit/c6113ed7f9df297e130d94436ceee310273d6430) Thanks [@wardpeet](https://github.com/wardpeet)! - Fix peerdpes for @mastra/core

## 0.11.0

### Minor Changes

- [#7032](https://github.com/mastra-ai/mastra/pull/7032) [`1191ce9`](https://github.com/mastra-ai/mastra/commit/1191ce946b40ed291e7877a349f8388e3cff7e5c) Thanks [@wardpeet](https://github.com/wardpeet)! - Bump zod peerdep to 3.25.0 to support both v3/v4

### Patch Changes

- [#7028](https://github.com/mastra-ai/mastra/pull/7028) [`da58ccc`](https://github.com/mastra-ai/mastra/commit/da58ccc1f2ac33da0cb97b00443fc6208b45bdec) Thanks [@wardpeet](https://github.com/wardpeet)! - Fix exportsmap

- [#6982](https://github.com/mastra-ai/mastra/pull/6982) [`94e9f54`](https://github.com/mastra-ai/mastra/commit/94e9f547d66ef7cd01d9075ab53b5ca9a1cae100) Thanks [@wardpeet](https://github.com/wardpeet)! - Fix AI peerdeps for NPM install

- [#6944](https://github.com/mastra-ai/mastra/pull/6944) [`a93f3ba`](https://github.com/mastra-ai/mastra/commit/a93f3ba05eef4cf17f876d61d29cf0841a9e70b7) Thanks [@wardpeet](https://github.com/wardpeet)! - Add support for zod v4

## 0.11.0-alpha.2

### Minor Changes

- [#7032](https://github.com/mastra-ai/mastra/pull/7032) [`1191ce9`](https://github.com/mastra-ai/mastra/commit/1191ce946b40ed291e7877a349f8388e3cff7e5c) Thanks [@wardpeet](https://github.com/wardpeet)! - Bump zod peerdep to 3.25.0 to support both v3/v4

## 0.10.6-alpha.1

### Patch Changes

- [#7028](https://github.com/mastra-ai/mastra/pull/7028) [`da58ccc`](https://github.com/mastra-ai/mastra/commit/da58ccc1f2ac33da0cb97b00443fc6208b45bdec) Thanks [@wardpeet](https://github.com/wardpeet)! - Fix exportsmap

## 0.10.6-alpha.0

### Patch Changes

- [#6982](https://github.com/mastra-ai/mastra/pull/6982) [`94e9f54`](https://github.com/mastra-ai/mastra/commit/94e9f547d66ef7cd01d9075ab53b5ca9a1cae100) Thanks [@wardpeet](https://github.com/wardpeet)! - Fix AI peerdeps for NPM install

- [#6944](https://github.com/mastra-ai/mastra/pull/6944) [`a93f3ba`](https://github.com/mastra-ai/mastra/commit/a93f3ba05eef4cf17f876d61d29cf0841a9e70b7) Thanks [@wardpeet](https://github.com/wardpeet)! - Add support for zod v4

## 0.10.7

### Patch Changes

- dd94a26: Dont rely on the full language model for schema compat
- 2fff911: Fix vnext working memory tool schema when model is incompatible with schema
- ae2eb63: Handle regex checks better, return description as a string rather than an object with pattern and flags.

## 0.10.7-alpha.1

### Patch Changes

- ae2eb63: Handle regex checks better, return description as a string rather than an object with pattern and flags.

## 0.10.7-alpha.0

### Patch Changes

- dd94a26: Dont rely on the full language model for schema compat
- 2fff911: Fix vnext working memory tool schema when model is incompatible with schema

## 0.10.6

### Patch Changes

- 4a406ec: fixes TypeScript declaration file imports to ensure proper ESM compatibility

## 0.10.6-alpha.0

### Patch Changes

- 4a406ec: fixes TypeScript declaration file imports to ensure proper ESM compatibility

## 0.10.5

### Patch Changes

- 4da943f: Fix Cannot read properties of undefined (reading 'typeName') in schema compat check

## 0.10.5-alpha.0

### Patch Changes

- 4da943f: Fix Cannot read properties of undefined (reading 'typeName') in schema compat check

## 0.10.4

### Patch Changes

- 0c85311: Fix Google models ZodNull tool schema handling

## 0.10.4-alpha.0

### Patch Changes

- 0c85311: Fix Google models ZodNull tool schema handling

## 0.10.3

### Patch Changes

- 98bbe5a: Claude cannot handle tuple schemas now.
- a853c43: Allow for object.passthrough in schema compat (aka MCP tool support).

## 0.10.3-alpha.1

### Patch Changes

- a853c43: Allow for object.passthrough in schema compat (aka MCP tool support).

## 0.10.3-alpha.0

### Patch Changes

- 98bbe5a: Claude cannot handle tuple schemas now.

## 0.10.2

### Patch Changes

- f6fd25f: Updates @mastra/schema-compat to allow all zod schemas. Uses @mastra/schema-compat to apply schema transformations to agent output schema.
- f9816ae: Create @mastra/schema-compat package to extract the schema compatibility layer to be used outside of mastra

## 0.10.2-alpha.3

### Patch Changes

- f6fd25f: Updates @mastra/schema-compat to allow all zod schemas. Uses @mastra/schema-compat to apply schema transformations to agent output schema.

## 0.10.2-alpha.2

### Patch Changes

- f9816ae: Create @mastra/schema-compat package to extract the schema compatibility layer to be used outside of mastra
