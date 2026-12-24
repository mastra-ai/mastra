---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

You can now give a Knowledge property schema a new `revision` without blocking the pages saved with the earlier one. New pages use the new definition. Existing pages stay editable while their values fit a definition stored for their own revision.

```ts
propertySchemas: {
  tickets: {
    revision: 'v2', // was 'v1'
    strict: true,
    types: { issue: { propertiesSchema } },
  },
}
```

Importers can declare a new `revision` too. Before this, the run failed. In a database created by an earlier version, run `createSchemaDefinitionStorage()` on the Knowledge store once first. For schemas in your Knowledge config, then save at least one page with each current definition before you change its revision.

If a change under the same `revision` can leave existing pages invalid, such as a new required property, Knowledge now logs a warning that names it. Stores have a new experimental `listSchemaDefinitions({ name })` method.
