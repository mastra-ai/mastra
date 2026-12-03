---
'mastra': patch
---

Platform CLI fixes:

- `mastra env restore --json` no longer prints the environment's variable values, matching the other `env` commands.
- `mastra sandboxes exec` passes the program as typed too, so a path with a space stays one word. Run pipes and other shell syntax through a shell, for example `-- sh -c 'ls -la | wc -l'`.
- `mastra datasets items delete` says which items it already deleted when a later one fails.
- Platform errors with an empty reason field fall back to the next field that has one.
