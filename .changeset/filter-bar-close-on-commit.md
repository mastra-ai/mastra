---
'@mastra/playground-ui': minor
---

Added `closeOnCommit` to `FilterBar.Input`. When set, the list closes once a condition is committed instead of reopening on the fields, for bars that mostly take a single condition. Focus stays in the input, and typing or ArrowDown reopens the list.

```tsx
<FilterBar.Input placeholder="Add a condition" closeOnCommit />
```
