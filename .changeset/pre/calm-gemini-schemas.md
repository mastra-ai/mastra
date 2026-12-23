---
'@mastra/schema-compat': patch
'@mastra/core': patch
---

Fixed Gemini tool calls that returned empty objects for recursive child nodes. Mastra changes only what Gemini, or the AI SDK's Gemini conversion, rejects or ignores. Before, every schema was rewritten: `additionalProperties` and `$schema` were removed, type arrays became `nullable`, `z.any()` became a long `anyOf`, and every constraint was moved into description text.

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
