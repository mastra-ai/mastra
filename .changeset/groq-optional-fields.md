---
'@mastra/core': patch
'@mastra/schema-compat': patch
---

Fixed Groq tools requiring optional arguments by default. Mastra keeps those fields optional and sends maps as objects. It combines plain open object intersections and preserves other `allOf` constraints without closing each branch separately. When reading `oneOf` arguments, Mastra keeps optional fields declared outside the selected branch, including nested fields shared by both schemas. Tools that set `strict: true` keep the strict schema.
