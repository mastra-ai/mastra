---
'@mastra/playground-ui': minor
---

Tables and lists load the same way everywhere: the real column labels stay in place and every loading row draws one text-height bar per column, with widths that vary a little from row to row.

- `TableSkeletonRows` fills a `Table` body while its rows load, under the table's real header. Give a column `align` and its bars sit on the same side as its loaded values.
- `DataList.LoadingRows` does the same for a `DataList`, reading its column count from the list. Pass `columns` when some are centered or right-aligned.
- `DataList.LoadingHeader` wraps the header of a list's skeleton, so nothing in it takes a click or focus until the loaded list replaces it.
- `DataListSkeleton` takes `headers`, so a list that is not mounted yet still shows its column labels. A label can carry its column's `align`.
- The agents, workflows, prompts, datasets, dataset items, experiments, experiment results, traces and logs lists now load under their real headers, and announce loading once to screen readers. Their skeletons take the list's sort props, so a sortable label looks the same before and after the rows arrive.

```tsx
<Table aria-busy={isLoading}>
  <Table.Header>…</Table.Header>
  <Table.Body>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Table.Body>
</Table>

<DataList columns="auto 1fr auto">
  <DataList.Top>…</DataList.Top>
  {isLoading ? <DataList.LoadingRows label="Loading agents" /> : rows}
</DataList>
```

**Changed defaults:** `DataListSkeleton` shows 10 rows instead of 3, and announces loading itself: if you wrap it in an element with `role="status"`, drop that one.

**Deprecated:** `DataListSkeletonRows`. Use `DataList.LoadingRows` inside the list instead.
