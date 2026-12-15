---
'@mastra/rag': patch
---

Fixed HTML chunking with `headers` or `sections` so it no longer drops or mislabels text ([#32835](https://github.com/mastra-ai/mastra/issues/32835), [#32836](https://github.com/mastra-ai/mastra/issues/32836)).

- Body text is now collected in document order, so it is kept when a heading is wrapped in another element (such as `<header>` or a `<div>`) or when the body sits in a different container than its heading.
- Text before the first heading is now returned in its own chunk without heading metadata instead of being dropped.
- Any CSS selector now works, such as `h2.title`, `[class=title]` or `article > h2`. Chunks get the configured metadata key instead of `"undefined"`, and each chunk stops at the next matching element. Upper-case tag names like `H2` work with `headers`, and class or attribute selectors are no longer lower-cased with `sections`.
