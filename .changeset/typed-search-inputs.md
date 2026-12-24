---
'@mastra/core': patch
---

Knowledge tools now identify four input errors by ID, so callers can report the reason without logging private arguments. The messages stay the same.

- `KNOWLEDGE_SEARCH_SCOPE_IS_PAGE`: `scope` contains a page reference instead of a scope address.
- `KNOWLEDGE_SEARCH_INCOMPATIBLE_FILTERS`: the search combines `pageProperties` with item filters.
- `KNOWLEDGE_SEARCH_QUERY_REQUIRED`: the query is empty and no `pageProperties` filter was supplied.
- `KNOWLEDGE_PIN_INVALID_DEPTH_OPTION`: `depth` was supplied for an operation other than pinning a list.
