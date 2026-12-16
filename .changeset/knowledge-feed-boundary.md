---
'@mastra/core': patch
'@mastra/pg': patch
---

Add the optional experimental `getPageActivityBoundary({ read })` storage method. PostgreSQL returns the last visible ascending activity position in one query, or `undefined` for an empty feed. Use the position as `after` with `order: 'asc'` to follow later changes without paging through prior activity.

```ts
if (store.getPageActivityBoundary) {
  const after = await store.getPageActivityBoundary({ read });
  const changes = await store.listPageActivity({ read, order: 'asc', after });
}
```

If the method is absent and the store supports ascending activity, page through the ascending feed and keep the last event's `position` instead.
