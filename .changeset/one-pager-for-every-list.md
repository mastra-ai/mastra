---
'@mastra/playground-ui': minor
---

Every list pages with `TablePagination` (`Table.Pagination`), passed as the `footer` of its `Table` or `DataList`, which places it 16px under the list. It hides itself on a single page. Without a total, pass `hasMore` instead of `pageCount`: the pages run to the current one, plus the next. `numbers={false}` and `align="start"` are for short lists in a panel.

```tsx
<DataList columns={columns} footer={<TablePagination page={page} hasMore={hasMore} onPageChange={setPage} />}>
  {rows}
</DataList>
```

`DataList.Pagination`, `FeedbackThread.Pagination` and `FeedbackThreadPaginationProps` are removed: render `TablePagination` instead (after `FeedbackThread.Items` in a feedback thread). `PromptsList` takes `page`, `pageCount` and `onPageChange` in place of `currentPage`, `hasMore`, `onNextPage` and `onPrevPage`.
