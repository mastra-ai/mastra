---
'mastra': minor
---

Added more Mastra Platform commands:

- `mastra agents show`, `update`, `threads`, and `messages` to inspect and change a managed agent and read its conversations.
- `mastra env restore` to bring back a deleted environment, and `mastra env vars unset` to remove variables while keeping the rest. `mastra env delete` now prints until when the environment can be restored.
- `mastra browsers` to start, watch (`live-view`), drive (`cdp-url`), and end hosted browser sessions, and to read their activity and recordings.
- `mastra datasets` to create datasets, add items from a JSON or JSONL file, and read, compare, and delete experiments.
- `mastra gateway` to create, cap, and revoke Mastra Gateway keys, list models, and report the project's usage.

```bash
mastra gateway keys create ci --model openai/gpt-5-mini --spend-limit 25 --spend-reset month
mastra datasets items add <datasetId> --file items.jsonl
mastra browsers create --record
```
