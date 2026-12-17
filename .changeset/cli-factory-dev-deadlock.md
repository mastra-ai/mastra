---
'mastra': patch
---

Fixed `mastra factory dev` exiting at startup with "Detected unsettled top-level await" and exit code 13. It now starts the dev server like `mastra dev`.
