---
'@mastra/core': minor
---

Added `schemaPredecessors` to `Knowledge` and `validateKnowledgePageRecord()`, so pages stay editable and movable after a compatible change to the property schema they use. List the earlier bindings you have checked; pages keep their original binding and new values follow the current definition. Any definition you don't list is still refused.

```ts
new Knowledge({
  storage,
  scopes,
  propertySchemas: { tickets: ticketsWithOptionalNote },
  schemaPredecessors: {
    tickets: { current: currentFingerprint, bindings: [page.schemaBinding] },
  },
});
```

Added `currentSchemas` to `createKnowledgeImporterHost()`, so an import that is already running follows a schema change. It runs inside each flush's transaction. Without it, flushes keep using the schemas from construction.

```ts
createKnowledgeImporterHost(knowledge, {
  bindings,
  currentSchemas: async () => ({ propertySchemas, schemaPredecessors }),
});
```
