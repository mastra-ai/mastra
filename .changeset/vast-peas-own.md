---
'@mastra/mcp-apps-components': patch
---

The trace viewer and the observability explorer now load an opened trace and its span details through Studio's data hooks. While a span's details load, the span panel shows a loading placeholder, and if they fail it says why, keeping the span's header and close button in place. A trace that fails to open shows an error with the reason, and spans already opened show again at once.
