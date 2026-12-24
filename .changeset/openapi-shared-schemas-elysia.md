---
'@mastra/elysia': patch
---

Reduced the size of the document that `getMastraOpenAPIDoc()` returns. Schemas that several routes repeat are now written once under `components.schemas` and referenced with `$ref`.
