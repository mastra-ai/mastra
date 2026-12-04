---
'@mastra/playground-ui': minor
'@mastra/mcp-apps-components': patch
---

Every list now pages with the same pager, `TablePagination` (`Table.Pagination`). Pass it as the table's `footer` (`Table` and `DataList` both take one) so it sits inside the table's frame. For lists without a total, such as a cursor API, pass `hasMore` instead of `pageCount`: the pages are numbered up to the current one, plus the next while more exist. A short list in a panel can use `numbers={false}` and `align="start"`.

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

`DataList.Pagination` and `FeedbackThread.Pagination` are removed, along with the `FeedbackThreadPaginationProps` type. Render `TablePagination` in the list's `footer` instead: with `pageCount` when the response has a total, or with `hasMore` when it doesn't. `PromptsList` now takes `page`, `pageCount` and `onPageChange` in place of `currentPage`, `hasMore`, `onNextPage` and `onPrevPage`.
