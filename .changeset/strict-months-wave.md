---
'@mastra/playground-ui': patch
---

Fixed list pages scrolling as a whole page. A `DataList` or inset `Table` that ends a `PageLayout` page now fills the space left under the content above it (also up to two wrappers down, as in page sections with a toolbar over the list), and its rows scroll under a sticky header, so the column names and filters stay in view. An inset `Table` is now no taller than its parent, like a `DataList`, with or without its `footer` pagination, and cells raised above the row link no longer draw over its sticky header.
