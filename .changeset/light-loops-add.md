---
'@mastra/schema-compat': patch
---

Fixed JSON Schema tool validation on Cloudflare Workers ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). Workers block the code generation Ajv relies on, so every tool whose input schema is JSON Schema (including workflows used as agent tools) failed with "Code generation from strings disallowed for this context", even for valid input. On Workers, validation now runs on `@cfworker/json-schema`. Bundlers that target Workers (Wrangler, the Cloudflare Vite plugin, the `cf` CLI) pick it up through the `workerd` export condition. Ajv is still used everywhere else.

Ajv isn't available on Workers, so passing `ajvOptions` to `toStandardSchema()` and calling `getAjv()` throw there. Three known differences from Ajv: `0.3` is accepted as a multiple of `0.1`, `a@b` is accepted as an `email`, and schemas that declare a `$schema` other than draft-07 or 2020-12 (such as 2019-09 or draft-04) are validated on Workers, while they fail validation elsewhere.
