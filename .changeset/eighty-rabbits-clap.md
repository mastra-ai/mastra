---
'@mastra/playground-ui': minor
---

Unified loading skeletons on one shimmer. Page header titles and descriptions, and `DataListSkeleton`, now use the shared `Skeleton` sweep instead of their own pulsing blocks, and header placeholders sit inside the text line so nothing moves when the title arrives. `Skeleton` now stops its sweep for people who prefer reduced motion. Added `SkeletonRows` and `TableSkeletonRows` for list and table loading states.

```tsx
<Table aria-busy={isLoading}>
  <Table.Header>…</Table.Header>
  <Table.Body>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Table.Body>
</Table>
```
