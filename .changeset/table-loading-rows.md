---
'@mastra/playground-ui': minor
---

Tables and lists load the same way everywhere: the real column labels stay in place and every loading row draws one text-height bar per column.

- `TableSkeletonRows` fills a `Table` body while its rows load, under the table's real header.
- `DataList.LoadingRows` does the same for a `DataList`, reading its column count from the list.
- `DataListSkeleton` takes `headers`, so a list that is not mounted yet still shows its column labels.
- `SkeletonCell` and `LOADING_ROWS` are the bar and row count both use.
- The workflows, datasets, experiments, traces and logs list skeletons now show their real headers.

```tsx
<Table>
  <Thead>…</Thead>
  <Tbody>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Tbody>
</Table>
```
