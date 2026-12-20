---
'@mastra/core': minor
'@mastra/platform': minor
---

Hosted Knowledge importers with a `replay` method can re-read selected refused records without moving their cursor. Update both packages and redeploy the app to advertise support. If `replay` is a class field instead of a method, declare `static readonly supportsReplay = true` on the importer.
