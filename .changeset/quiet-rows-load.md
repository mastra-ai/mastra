---
'@mastra/playground-ui': minor
---

Added a load-more form to `Sidebar.NavShowMore`'s row variant, for lists that load in pages. Give it `label`, `onLoadMore` and `loading` instead of a count: it looks like the Show more row, says what it loads, and shows a loader while the next page loads, like a loading Button. Its props are exported as `SidebarNavLoadMoreProps`; `SidebarNavShowMoreProps` stays the fold props.

```tsx
<Sidebar.NavShowMore variant="row" label="Show older threads" loading={isFetchingNextPage} onLoadMore={fetchNextPage} />
```
