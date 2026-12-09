---
'@mastra/schema-compat': patch
---

Fixed OpenAI tools whose input uses a Zod 4 discriminated union (or `z.xor`) being rejected by OpenAI with `got 'type: "None"'`. These unions are now sent as a plain `anyOf`, and optional fields in every union branch now validate correctly when the model sends `null` for them. Fixes [#32376](https://github.com/mastra-ai/mastra/issues/32376).
