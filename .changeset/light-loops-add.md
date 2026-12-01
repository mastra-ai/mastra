---
'@mastra/schema-compat': patch
---

Fixed JSON Schema tool validation on Cloudflare Workers ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). Workers block the code generation Ajv relies on, so every tool whose input schema is JSON Schema (including workflows used as agent tools) failed with "Code generation from strings disallowed for this context", even for valid input. When Ajv can't compile, validation now falls back to `@cfworker/json-schema`. Ajv is still used everywhere else.

In that fallback, custom `ajvOptions` (extra formats or keywords) are ignored with a warning, and `getAjv()` throws. Two known differences from Ajv: `0.3` is accepted as a multiple of `0.1`, and `a@b` is accepted as an `email`.
