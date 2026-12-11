---
'@mastra/core': minor
'@mastra/libsql': minor
'@mastra/pg': minor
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

The schemas are checked when the importer is defined and appear in its manifest as `propertySchemas`. Each run start saves them to the store as `<importer id>/<name>` (here `feedback/feedback`), so importer schemas never clash with config schemas or with each other, and any Knowledge on the same store resolves them. A sequence the importer declares stores that full name as its `itemSchema`, and agents can name it too. An `itemSchema` the importer doesn't declare still names a schema from Knowledge config `propertySchemas`, which takes only plain names.

A run start refuses incompatible changes to a declared schema's `propertiesSchema` or a declared type's properties; declare a new schema or type instead. Stored schemas and types omitted by an older importer declaration stay available, so rolling back an importer does not delete types or refuse the run. A run start also refuses a declaration whose merge with the stored types would pass the schema limits, such as 50 types, and saves nothing. An unchanged effective schema is not rewritten. New types, labels and descriptions are saved. LibSQL and Postgres keep the saved schemas in a new `mastra_knowledge_sequence_schemas` table.
