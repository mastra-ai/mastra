---
'@mastra/core': patch
'@mastra/schema-compat': patch
---

Fixed Groq tools requiring optional arguments by default. Mastra keeps those fields optional and sends maps as objects. It combines compatible `allOf` fields and keeps intersections that would lose constraints. When reading `oneOf` arguments, Mastra keeps optional fields declared outside the selected branch. Tools that set `strict: true` keep the strict schema.
