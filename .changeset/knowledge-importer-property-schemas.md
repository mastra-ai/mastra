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

The schemas are checked when the importer is defined and appear in its manifest as `propertySchemas`. Knowledge keeps each one as `<importer id>/<name>` (here `feedback/feedback`), so importer schemas never clash with config schemas or with each other. A sequence the importer declares stores that full name as its `itemSchema`, and agents can name it too. An `itemSchema` the importer doesn't declare still names a schema from Knowledge config `propertySchemas`.
