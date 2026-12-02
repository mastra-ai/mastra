---
'@mastra/playground-ui': minor
---

Added `viewForUrl` to `Sidebar.NavStack`, the function that says which view a URL opens. Pass the same function you use to pick `value`, and links that lead into another view show the caret by themselves, by the same rule that opens it. A link inside the view it points to shows none. `opensView` on a link still sets the caret explicitly, `true` or `false`.

```tsx
const viewForUrl = (url: string) => (url === '/gateway' || url.startsWith('/gateway/') ? 'gateway' : undefined);

<Sidebar.NavStack value={viewForUrl(pathname) ?? 'root'} onValueChange={navigateBack} viewForUrl={viewForUrl}>
  ...
</Sidebar.NavStack>;
```
