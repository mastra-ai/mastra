---
'@mastra/core': patch
---

Fixed `recover()` on durable and evented agents reading a dynamic `defaultOptions` twice for one recovered run. A `defaultOptions` function now runs once per recovery, like it does for `generate()`, `stream()` and resumes.
