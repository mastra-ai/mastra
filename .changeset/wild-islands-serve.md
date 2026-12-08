---
'@mastra/mcp-apps-components': patch
---

Observability widget charts now show why the server refused a read, instead of a retry that would fail the same way. A `queryObservability` tool can answer `{ data: null, refused: '<reason>' }` to report a refusal.
