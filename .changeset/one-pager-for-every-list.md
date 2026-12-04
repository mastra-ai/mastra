---
'@mastra/playground-ui': minor
'@mastra/mcp-apps-components': patch
---

Every list now pages with the same pager, `TablePagination` (`Table.Pagination`). For lists without a total, such as a cursor API, pass `hasMore` instead of `pageCount`: the pager then shows Prev and Next only.

```tsx
import { PaginatedList, TablePagination } from '@mastra/playground-ui/components/Table';

<PaginatedList>
  <EventsTable events={data.events} />
  <TablePagination aria-label="Event pages" page={page} hasMore={data.hasMore} onPageChange={setPage} />
</PaginatedList>;
```

Wrap a list and its pager in `PaginatedList` (from the same import): it puts the pager 16px under the list and keeps it there while a long list scrolls.

`DataList.Pagination` and `FeedbackThread.Pagination` are removed, along with the `FeedbackThreadPaginationProps` type. Render `TablePagination` after the list, inside `PaginatedList`, instead: with `pageCount` when the response has a total, or with `hasMore` when it doesn't. `PromptsList` now takes `page`, `pageCount` and `onPageChange` in place of `currentPage`, `hasMore`, `onNextPage` and `onPrevPage`.
