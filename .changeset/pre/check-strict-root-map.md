---
'@mastra/schema-compat': minor
---

New export `isOpenAIStrictRootMap(schema)` from `@mastra/schema-compat` tells whether OpenAI strict mode sends a tool schema as `{ entries }` because its whole input is a map.

```ts
import { isOpenAIStrictRootMap } from '@mastra/schema-compat';

isOpenAIStrictRootMap({ type: 'object', additionalProperties: { type: 'string' } }); // true
```
