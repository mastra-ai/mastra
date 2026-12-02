---
'@mastra/playground-ui': minor
---

Added `viewForUrl` to `Sidebar.NavStack`, the function that says which view a pathname leads to. Links that lead into another view then show the caret by themselves. It receives the link's pathname without query or hash, so it can be the same function that picks `value`. A link inside the view it points to shows none. `opensView` on a link still sets the caret explicitly, `true` or `false`.

```tsx
const viewForUrl = (pathname: string) =>
  pathname === '/gateway' || pathname.startsWith('/gateway/') ? 'gateway' : undefined;

<Sidebar.NavStack value={viewForUrl(pathname) ?? 'root'} onValueChange={navigateBack} viewForUrl={viewForUrl}>
  ...
</Sidebar.NavStack>;
```
