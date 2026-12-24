---
'@mastra/core': minor
'@mastra/platform': patch
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

`listPageActivity` can now read one folder of a busy scope oldest first, so a reader no longer has to fetch and drop every unrelated change itself. `folderId` returns only events of that page and the pages under it, by where they are now. The store skips the rest. When no more events match, `scannedTo` says the last position it checked. A reader can continue after it instead of checking the skipped events again.

```ts
const { events, nextCursor, scannedTo } = await storage.listPageActivity({
  read,
  order: 'asc',
  folderId: folder.id,
  after: savedPosition,
});
savedPosition = nextCursor ?? scannedTo ?? events.at(-1)?.position ?? savedPosition;
```

`folderId` works only with `order: 'asc'`. It stops at child scopes. Check `storage.getCapabilities().supportsActivityFolder` before using it: older stores can ignore the filter. PlatformKnowledge rejects it with `KnowledgeUnsupportedCapabilityError`. In-memory, LibSQL and PostgreSQL support it. MySQL and MongoDB refuse it with a `RangeError`, as they refuse oldest-first reads.
