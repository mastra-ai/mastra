---
'@mastra/schema-compat': patch
---

Fixed Claude tools defined with JSON Schema losing `pattern`, `minLength`, and `maxLength` constraints. These are now kept for all Claude models except `claude-3.5-haiku`, matching how Zod tool schemas are already handled.
