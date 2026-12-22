---
"@mastra/temporal": patch
---

Fixed two tracing gaps in Temporal workflows. `run.resume()` now applies its `tracingOptions` to the resumed run span, and `.map()` callbacks receive `tracingContext`.
