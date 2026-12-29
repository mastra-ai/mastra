---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

You can now give a Knowledge property schema a new `revision` without blocking the pages saved with the earlier one. New pages use the new definition. Existing pages stay editable while their values fit a definition stored for their own revision.

```ts
import { Knowledge } from '@mastra/core/knowledge'
import { LibSQLStore } from '@mastra/libsql'

const knowledge = new Knowledge({
  storage: new LibSQLStore({ id: 'tickets', url: 'file:./knowledge.db' }),
  scopes: { 'team:$id': { access: [{ principal: 'self', role: 'editor' }] } },
  propertySchemas: {
    tickets: {
      revision: 'v2', // was 'v1'
      strict: true,
      types: { issue: { propertiesSchema: { type: 'object', properties: { count: { type: 'number' } } } } },
    },
  },
})
```

Importers can declare a new `revision` too. Before this, the run failed. After an upgrade, for schemas in your Knowledge config, save at least one page with each current definition before you change its revision.

For configured schemas, Knowledge warns about risky changes under the same `revision` by comparing the current definition with the stored definition the page started with, if available. Importers must use a new revision for changes such as a new required property. Stores have a new experimental `listSchemaDefinitions({ name })` method.
