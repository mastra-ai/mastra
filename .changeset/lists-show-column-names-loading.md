---
'@mastra/playground-ui': patch
---

Improved the loading state of lists. The placeholder rows are now easy to see, and `DataListSkeleton` accepts the list's own `header`, so its column names show from the start.

```tsx
<DataListSkeleton columns={COLUMNS} header={<RunsHeader />} />
```
