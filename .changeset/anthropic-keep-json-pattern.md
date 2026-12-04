---
'@mastra/schema-compat': patch
---

Fixed Claude tools defined with JSON Schema losing `pattern`, `minLength`, and `maxLength` constraints. These are now kept for all Claude models except Claude 3.5 Haiku. Claude 3.5 Haiku is now also detected by its real model ID (`claude-3-5-haiku-20241022`), so its string constraints are moved into the description as intended.
