---
'@mastra/memory': patch
---

Fixed the `recall` tool so agents can page through an entire large tool result with `partIndex` and `charOffset`. Previously, everything after roughly the first 4,000 tokens was unreachable and the result was reported as complete.
