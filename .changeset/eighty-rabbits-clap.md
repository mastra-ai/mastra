---
'@mastra/playground-ui': minor
---

Loading states now come from the components that load, with one shimmer, so apps no longer draw their own pulsing blocks, spinners or full-screen loaders and nothing jumps when data arrives.

**Added**

- `DataList.LoadingRows`: skeleton rows under the list's real header, filling every column. `DataList.NextPageLoading` shows the same rows instead of "Loading more data..." text.
- `TableSkeletonRows` for `Table`, `SkeletonCell` (the bar both use, so table and list rows look the same; 10 rows by default), and `SkeletonRows` (now in `components/Skeleton`, with optional `widths`).
- `Combobox isLoading`: disabled, busy, empty and "Loading…" while its options load.
- `DataListSkeleton label`: it announces itself, so no wrapper is needed.
- `WorkspaceTreeViewSkeleton` (from `domains/workspace`): the workspace file view (files aside and open file) with skeleton tree rows, for a host that is still deciding which workspace to show.
- `MetricsCard.Loading kind` (`'bar' | 'line' | 'table'`) draws the card's shape instead of a spinner.
- Lint rule `playground-ui/no-adhoc-loading` (in `recommended`): no `Spinner` or `BrandLoader` (a button running its action is `<Button loading>`), no `animate-pulse` / `animate-spin`, no "Loading…" copy. Apps spread `appLoadingRule`, which also reports the raw `Skeleton`, so their skeletons come from shared components.

```tsx
<DataList columns={columns}>
  <DataList.Top>…</DataList.Top>
  {isLoading ? <DataList.LoadingRows label="Loading agents" /> : rows}
</DataList>

<Table aria-busy={isLoading}>
  <Table.Header>…</Table.Header>
  <Table.Body>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Table.Body>
</Table>
```

**Changed**

- `Skeleton` stops its sweep for reduced motion and renders a block `span`, so it is valid inside headings and paragraphs.
- Page header, `MainHeader`, `EntityHeader` and `DataListSkeleton` placeholders sit inside the real text line. `DataPanel.LoadingData` shows field lines instead of a spinner.
- Dataset and experiment skeletons live next to their components. Their exports keep the same names.

**Deprecated**

- `MetricsKpiCard.Loading`: use `<MetricsKpiCard.ValueRow isLoading />`.
- `DataDetailsPanelLoadingDataProps`: use `DataPanelLoadingDataProps`.
- `SkeletonRows` from `domains/factory`: import it from `components/Skeleton`.
- `TraceColumnsMenuSkeleton`: use `ColumnsMenuSkeleton`.
- `DataListSkeletonRows`: use `DataList.LoadingRows`, which reads the column count from its list.
