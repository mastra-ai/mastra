---
'mastra': minor
---

Added `mastra projects create --config <file>` to create a project of managed agents from a YAML or JSON config. The config describes the agents, their instructions and tools, Knowledge pages, and Factory boards and intake rules. It never holds credentials: the CLI opens a setup page in your browser to connect accounts, pick repositories and enter secrets. Use `--validate-only` to check a config without creating anything.

```bash
mastra projects create --config project.yaml --validate-only
mastra projects create --config project.yaml
```
