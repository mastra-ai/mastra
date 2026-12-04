---
'@mastra/playground-ui': minor
'@mastra/mcp-apps-components': patch
---

Every list now pages with the same pager, `TablePagination` (`Table.Pagination`). Pass it as the list's `footer`: an inset `Table` and a `DataList` put it inside their frame (the default `Table` renders it right after the table). For lists without a total, such as a cursor API, pass `hasMore` instead of `pageCount`: the pages are numbered up to the current one, plus the next while more exist. A short list in a panel can use `numbers={false}` and `align="start"`.

```tsx
import { DataList } from '@mastra/playground-ui/components/DataList';
import { TablePagination } from '@mastra/playground-ui/components/Table';

<DataList
  columns={columns}
  footer={<TablePagination aria-label="Event pages" page={page} hasMore={data.hasMore} onPageChange={setPage} />}
>
  {rows}
</DataList>;
```

`DataList.Pagination` and `FeedbackThread.Pagination` are removed, along with the `FeedbackThreadPaginationProps` type. Render `TablePagination` in the `DataList`'s `footer` instead; for `FeedbackThread`, render it as a child after `FeedbackThread.Items`. Pass `pageCount` when the response has a total, or `hasMore` when it doesn't. `PromptsList` now takes `page`, `pageCount` and `onPageChange` in place of `currentPage`, `hasMore`, `onNextPage` and `onPrevPage`.
