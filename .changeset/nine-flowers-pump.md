---
'@mastra/core': patch
---

Fixed structured output on regular agents when a fallback model answers. Optional fields a strict OpenAI fallback returns as `null` are now dropped, so they pass validation. A non-strict model's `null` values are kept, even when another model in the list is strict.
