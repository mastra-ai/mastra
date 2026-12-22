---
'@mastra/playground-ui': patch
---

Knowledge search can show a short host note under its results, such as how they were ranked. When a search returns nothing, the dropdown now says "No pages match" instead of staying closed.

```tsx
const source = {
  ...knowledgeSource,
  useSearch: (query: string) => {
    const search = useKnowledgeSearch(query);
    return {
      ...search,
      data: search.data && { ...search.data, note: `${search.data.ranking} ranking` },
    };
  },
};
```
