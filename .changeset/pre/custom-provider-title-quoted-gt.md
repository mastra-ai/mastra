---
'@mastra/code-sdk': patch
---

Fixed custom provider error details from HTML error pages when a tag has a `>` inside a quoted attribute, such as `<title data-note="x > y">`. The page title and text are now read correctly instead of including part of the attribute.
