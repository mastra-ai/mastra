---
'@mastra/schema-compat': patch
---

Fixed `JSONSchema7`, `Schema` and `jsonSchema` exported from `@mastra/schema-compat` being typed as `any`. The published declarations pointed at a `json-schema/index.js` file that does not exist, so these exports silently lost their types in every project. They now resolve to the real types.
