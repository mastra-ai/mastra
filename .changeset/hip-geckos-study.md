---
'mastra': patch
---

Added word search examples to `mastra api trace query --help` and `mastra api span query --help`. On Mastra Platform, use the `hasAllTokens` predicate to find spans by the words in their input, output, or error. The help marks these examples as Mastra Platform only, because self-hosted servers reject word search:

```bash
mastra api span query '{"timeRange":{"from":"2026-08-07T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"hasAllTokens","left":{"path":"error"},"right":{"literal":"connection refused"}}}'
```
