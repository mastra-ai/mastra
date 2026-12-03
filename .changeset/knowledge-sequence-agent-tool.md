---
'@mastra/core': patch
---

Agents can write sequence items with the new `knowledge_sequence` tool: `append` adds an item to a sequence the agent can contribute to, and `edit`/`remove` change only items the agent wrote, at the version it last read. Ownership is per agent ID, not per resource or thread: runs with the same agent ID can edit and remove that agent's items across contexts when they have the required scope access. Scope owners can remove another writer's ordinary item. Replies to a reply attach to the root item, timestamps are bounded to a minute ahead and a day back, and on ordered lists agents can place items with one of `position`, `after` or `before`. `knowledge_page` can now create a page as a sequence with `sequence: { orderBy, itemSchema? }`, where `itemSchema` names a property schema from Knowledge config or the store; an unknown name refuses the call. Appends and edits are checked against that schema, and a sequence whose schema is no longer declared refuses appends and edits. Authorized removals still work. `knowledge_read` shows a sequence's `orderBy`, its resolved `itemSchema` (with `schemaUnavailable: true` when the lookup fails, and the items still listed), and each item's `ref` and `version`.

```ts
const tools = knowledge.createTools();
if (!tools.knowledge_page?.execute || !tools.knowledge_sequence?.execute) {
  throw new Error('Enable page and sequence write tools.');
}
const { page } = await tools.knowledge_page.execute(
  { op: 'write', scope: 'org:acme', name: 'Deploys', sequence: { orderBy: 'timeline' } },
  context,
);
const { item } = await tools.knowledge_sequence.execute(
  { op: 'append', in: page.ref, title: 'Shipped v2', body: 'All green.' },
  context,
);
await tools.knowledge_sequence.execute({ op: 'edit', item: item.ref, version: item.version, body: 'Rolled back.' }, context);
```

The item write is refused, and no item changes, if the sequence page moves to another scope or is deleted while the call runs. Append and edit also refuse a changed item schema. Edit and remove refuse an item that stops being the agent's, except that a scope owner may still remove another writer's item. Append refuses a reply whose parent is removed. Remove returns the item's ref at the path where its sequence page sits when the write commits. Scope pages the run created when it started stay. A version-checked write is stored even when an earlier edit carries a later `editedAt`. `Knowledge.onChange` listeners receive `{ kind: 'item', op: 'create' | 'update' | 'remove', pageId, itemId }` for each item a write created, changed or removed.

`knowledge_sequence` needs storage that supports transactions. The in-memory, LibSQL and PostgreSQL stores, which are the stores with sequences, support them.
