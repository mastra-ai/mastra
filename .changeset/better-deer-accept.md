---
'@mastra/schema-compat': patch
---

JSON Schema validation issues now carry `code` and `expected` for type errors, and `code` and `missingProperty` for missing required properties, on both Node and Cloudflare Workers. Tools can use them to tell the model what to fix (#32643).
