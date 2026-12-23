---
'@mastra/server': patch
---

Reduced the size of `/api/openapi.json` from 3.7 MB to 0.9 MB. Schemas that several routes repeat are now written once under `components.schemas` and referenced with `$ref`.
