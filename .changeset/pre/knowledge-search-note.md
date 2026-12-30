---
'@mastra/playground-ui': patch
---

Knowledge search can show a short host note under its results, such as how they were ranked. When a search returns nothing, the dropdown now says "No pages match" instead of staying closed.

```tsx
// Spread your existing explorer source and add a note to its search answers.
const withSearchNote = (source: KnowledgeExplorerSource, note: string): KnowledgeExplorerSource => ({
  ...source,
  useSearch: (query) => {
    const search = source.useSearch(query);
    return { ...search, data: search.data && { ...search.data, note } };
  },
});
```
