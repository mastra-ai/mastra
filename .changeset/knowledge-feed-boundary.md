---
'@mastra/core': patch
'@mastra/pg': patch
---

Add the optional experimental `getPageActivityBoundary({ read })` storage method. PostgreSQL returns the last visible ascending activity position in one query, or `undefined` for an empty feed. Use the position as `after` with `order: 'asc'` to follow later changes without paging through prior activity.
