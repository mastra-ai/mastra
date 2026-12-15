---
'@mastra/core': patch
---

Fixed structured output on regular agents when a strict fallback or `prepareStep` model answers in place of a non-strict primary. Optional fields the strict model returns as `null` are now dropped, so they pass validation, as they already were when the primary was strict. A fallback or `prepareStep` model after a non-strict primary still keeps its `null` values when its request is not sent as strict JSON schema, for example with `jsonPromptInjection: true`, a free-form schema such as `z.record()`, or `strictJsonSchema: false`.
