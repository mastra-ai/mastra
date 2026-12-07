---
'mastra': patch
---

`mastra agents delete`, `mastra filesystems delete`, `mastra datasets delete`, and `mastra datasets experiments delete` now ask before deleting, like project, Memory, and Knowledge deletes, since none of them can be undone. Pass `--yes` to skip the question.

Deletes no longer wait on a question nobody can see. Without `--yes`, a delete now refuses and deletes nothing when stdout is redirected, in CI, or with `--json`, not only when stdin isn't a terminal:

```bash
mastra datasets delete <datasetId> --yes --json > result.json
```
