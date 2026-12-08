---
'@mastra/core': minor
---

Knowledge importers can declare their own property schemas, so a sequence importer works without adding its schemas to Knowledge config.

```ts
class FeedbackImporter extends KnowledgeImporter({
  id: 'feedback',
  label: 'Feedback',
  propertySchemas: { feedback: { types: { bug: { label: 'Bug' } } } },
}) {
  async import(ctx) {
    await ctx.items.upsert({ sourceId: 'feedback', title: 'Feedback', body: '', sequence: { itemSchema: 'feedback' } });
  }
}
```

The schemas are checked when the importer is defined and appear in its manifest as `propertySchemas`. A schema of the same name in Knowledge config `propertySchemas` wins. Two importers may declare the same name only with the same schema.
