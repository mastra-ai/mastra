---
'@mastra/playground-ui': minor
---

Loading states now come from one set of shared skeletons, with one shimmer, so pages no longer draw their own pulsing blocks or spinners and nothing jumps when data arrives.

**Added**

- `TableSkeletonRows` for `Table`, `SkeletonRows` (now in `components/Skeleton`, with optional `widths`), and `Sidebar.NavSkeleton` for sidebar lists.
- `Combobox isLoading`: disabled, busy, empty and "Loading…" while its options load.
- `DataListSkeleton label`: it announces itself, so no wrapper is needed.
- `MetricsCard.Loading kind` (`'bar' | 'line' | 'table'`) draws the card's shape instead of a spinner.

```tsx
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
