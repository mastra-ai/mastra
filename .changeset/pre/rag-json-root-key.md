---
'@mastra/rag': patch
---

Fixed JSON chunking dropping a top-level key named `root`. `{"root":{"a":…,"b":…}}` was chunked as `{"a":…}` and `{"b":…}`; chunks now keep the `root` wrapper like any other key.
