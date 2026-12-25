---
'@mastra/playground-ui': minor
---

Added a load-more form to `Sidebar.NavShowMore`'s row variant, for lists that load in pages. Give it `onLoadMore` and `loading` instead of a count: it's the same "Show more" row, and shows a loader while the next page loads, like a loading Button. Its props are exported as `SidebarNavLoadMoreProps`; `SidebarNavShowMoreProps` stays the fold props.

```tsx
<Sidebar.NavShowMore variant="row" loading={isFetchingNextPage} onLoadMore={fetchNextPage} />
```
