---
"@mastra/schema-compat": patch
---

Fixed JSON Schema to Zod conversion so text from the schema always stays inside string literals in the generated code. A crafted schema could otherwise run code when it was compiled.
