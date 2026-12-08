---
'mastra': patch
---

`mastra sandboxes exec` no longer prints a malformed `--var` value in its error, since it may be a secret. The error names the `--var` by position instead, for example `--var 2 expects KEY=VALUE`.
