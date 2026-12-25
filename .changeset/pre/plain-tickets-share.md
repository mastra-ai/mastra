---
'@mastra/core': minor
---

Added `defineKnowledgeConfig()`, which declares Knowledge scopes and property schemas from the Zod objects your app already uses. Knowledge then accepts the same properties your app does.

```ts
import { Knowledge, defineKnowledgeConfig } from '@mastra/core/knowledge';
import { z } from 'zod';

const ticket = z.strictObject({ subject: z.string(), urgent: z.boolean().optional() });

const definition = defineKnowledgeConfig({
  scopes: { 'team:$teamId': { access: [{ principal: 'self', role: 'editor' }] } },
  propertySchemas: { support: { strict: true, types: { ticket } } },
});

const knowledge = new Knowledge({ id: 'acme', ...definition });
```

A rule Knowledge can't run, such as `.refine()` or `.min()`, throws an error naming the field. For other validators, pass the JSON Schema they export.

Knowledge page and sequence writes now accept a top-level property set to `undefined` and leave it out. Before, they refused the write.
