---
'@mastra/core': patch
---

Fixed agents ignoring `readOnly` set on the Memory constructor. With `new Memory({ options: { readOnly: true } })`, `generate()` and `stream()` recall history but no longer save the new turn. A per-call `memory.options.readOnly` still takes precedence.
