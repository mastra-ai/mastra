---
'@mastra/core': patch
---

Fixed evented workflows losing `setState()` updates made inside a nested workflow that runs as a `.parallel()` or `.branch()` arm. The updates were dropped when another arm finished later.
