---
'@mastra/playground-ui': patch
'@mastra/react': patch
'@mastra/mcp-apps-components': patch
---

Updated the bundled styles to Tailwind CSS 4.3.5. Hover and focus styles that depend on a parent or sibling element now update faster, and Safari versions that no longer support `margin-trim: inline` no longer apply the `@property` fallback.
