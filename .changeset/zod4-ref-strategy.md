---
'@mastra/schema-compat': patch
---

Fixed `zodToJsonSchema` ignoring the `root`, `relative` and `seen` reference strategies for Zod 4 schemas. Passing one of these strategies now emits `$ref` pointers to shared `$defs` for reused subschemas, and those definitions get the same nullable normalization as inline schemas. Calls that omit the strategy or pass `none` keep the existing inline output. Recursive Zod 4 schemas, which are always placed in `$defs`, now also get this nullable normalization inside their definitions. Fixes [#32467](https://github.com/mastra-ai/mastra/issues/32467).

```ts
const location = z.object({ city: z.string() });
const trip = z.object({ origin: location, destination: location.optional() });

zodToJsonSchema(trip, 'jsonSchema7', 'root');
// properties.origin and properties.destination are now { $ref: '#/$defs/__schema0' }
```
