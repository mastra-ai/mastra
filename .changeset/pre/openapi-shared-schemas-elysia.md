---
'@mastra/elysia': patch
---

Reduced the size of the document that `getMastraOpenAPIDoc()` returns. Schemas that several routes repeat are now written once under `components.schemas` and referenced with `$ref`. Each shared schema is named after its `title`, or else after the route and location where it first appears, such as `PostOrdersBody_Items`.
