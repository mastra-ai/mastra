---
'@mastra/playground-ui': patch
---

Updated the bundled stylesheet to Tailwind CSS 4.3.5. Hover and focus styles that depend on a parent or sibling element now update faster, and Safari versions that no longer support `margin-trim: inline` get the right `@property` fallback.
