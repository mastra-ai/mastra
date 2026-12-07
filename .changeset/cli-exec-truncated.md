---
'mastra': patch
---

`mastra sandboxes exec` now says when the Platform cut a command's output short. It prints a note on stderr, and `--json` output includes `truncated`. The exit code is still the command's own.
