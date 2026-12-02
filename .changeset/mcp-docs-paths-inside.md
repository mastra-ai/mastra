---
'@mastra/mcp-docs-server': patch
---

Embedded docs tools now only read files inside the installed package: `readMastraDocs` topics and files, and the type and implementation paths from `SOURCE_MAP.json`. Package names must be `@mastra/*`. The migration tool now uses the same containment check.
