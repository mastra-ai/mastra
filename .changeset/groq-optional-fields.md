---
'@mastra/core': patch
'@mastra/schema-compat': patch
---

Fixed Groq tools requiring optional arguments by default. Mastra keeps those fields optional and sends maps as objects. It still combines `allOf` fields so Groq can see them. Tools that set `strict: true` keep the strict schema.
