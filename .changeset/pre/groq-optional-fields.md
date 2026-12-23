---
'@mastra/core': patch
'@mastra/schema-compat': patch
---

Fixed Groq tools requiring optional arguments by default. Mastra keeps those fields optional and sends maps as objects. For non-strict Groq tools, Mastra no longer adds `additionalProperties: false`. Models can send extra fields on open objects. Explicit closures and original input validation still apply. Mastra combines plain open object intersections and preserves other `allOf` constraints. When reading `oneOf` arguments, Mastra keeps optional fields declared outside the selected branch, including nested fields shared by both schemas. Tools that set `strict: true` keep the strict schema.
