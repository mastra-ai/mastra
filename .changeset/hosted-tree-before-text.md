---
'@mastra/platform': patch
---

Added support for `ctx.items.declare({ ...item, deferBody: true })` and `ctx.items.bodies` in importers that run in your app and save to hosted Knowledge. An importer can save its page tree first and fill in each page's text later. `ctx.items.bodies` is `undefined` until the Knowledge API supports it. Until then, `deferBody: true` fails with `unsupported` and plain declarations still work.
