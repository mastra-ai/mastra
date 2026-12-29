---
'@mastra/playground-ui': minor
---

Changed the search on Factory boards to rest as an icon button that opens into the search field when you click it. It stays open while it holds a search, and closes on Escape or when you leave it empty.

`SearchInput` has a new `collapsible` prop for the same behavior elsewhere. It is off by default, so existing search fields look and work as before.

```tsx
<SearchInput label="Search cards" collapsible value={search} onValueChange={setSearch} />
```
