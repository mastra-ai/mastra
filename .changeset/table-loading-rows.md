---
'@mastra/playground-ui': minor
---

Tables and lists load the same way everywhere: the real column labels stay in place and every loading row draws one text-height bar per column, with widths that vary a little from row to row.

- `TableSkeletonRows` fills a `Table` body while its rows load, under the table's real header. Give a column `align` and its bars sit on the same side as its loaded values.
- `DataList.LoadingRows` does the same for a `DataList`, reading its column count from the list. Pass `columns` when some are centered or right-aligned.
- `DataListSkeleton` takes `headers`, so a list that is not mounted yet still shows its column labels. A label can carry its column's `align`.
- `SkeletonCell` and `LOADING_ROWS` are the bar and row count both use.
- The agents, workflows, prompts, datasets, dataset items, experiments, experiment results, traces and logs lists now load under their real headers, and announce loading once to screen readers.

```tsx
<Table>
  <Table.Header>…</Table.Header>
  <Table.Body>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Table.Body>
</Table>
```
