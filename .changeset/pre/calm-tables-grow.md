---
'@mastra/core': minor
---

Changed how Knowledge treats pages after you edit the property schema they use. Pages now stay editable, movable and restorable as long as their values fit the current schema, so you can add an optional property without creating a new schema.

```ts
new Knowledge({
  storage,
  scopes,
  propertySchemas: {
    tickets: {
      strict: true,
      revision: 'v1',
      types: {
        issue: {
          propertiesSchema: {
            type: 'object',
            properties: { count: { type: 'number' }, note: { type: 'string' } }, // `note` is new
            required: ['count'],
          },
        },
      },
    },
  },
});
```

A page whose values don't fit is refused until you replace its properties. Changing `revision` or `strict` still blocks changes to existing pages. Schemas that an importer declares keep their stricter registration rules.
