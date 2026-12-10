---
'@mastra/core': patch
---

Fixed structured output on regular agents when a fallback model or a `prepareStep` model answers. The model that answers now decides how `null` is handled. Optional fields a strict OpenAI fallback returns as `null` are dropped, so they pass validation. A non-strict model's `null` values are kept, even when another model in the list is strict, when `prepareStep` swaps in a non-strict model, or when an OpenAI-compatible fallback sets `strictJsonSchema: false`.
