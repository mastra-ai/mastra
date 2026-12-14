---
'@mastra/core': patch
---

Fixed structured output on regular agents when a fallback model or a `prepareStep` model answers. The model that answers now decides how `null` is handled. Optional fields a strict OpenAI fallback returns as `null` are dropped, so they pass validation. The `null` values of a fallback or `prepareStep` model are kept when its request is not sent as strict JSON schema, for example with `jsonPromptInjection: true`, a free-form schema such as `z.record()`, or `strictJsonSchema: false`, even when another model in the list is strict.
