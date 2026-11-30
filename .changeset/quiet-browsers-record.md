---
'@mastra/playground-ui': minor
---

Added a `browsers` EmptyStateArt drawing: a browser window with a tab, address bar and page. While working, its recording lamp blinks and a cursor moves toward the play badge; when failed, the page shows a cross.

```tsx
<EmptyStateArt name="browsers" state="working" />
```
