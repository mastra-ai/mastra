---
'mastra': minor
---

Added `mastra knowledge scopes apply`, which applies the Knowledge scopes and property schemas your app declares in code to a hosted Knowledge instance. It shows what would change and asks before applying anything, so access rules never change just because a server started.

```bash
mastra knowledge scopes apply --app support --instance <instanceId>
```

It reads the `knowledge` export of `knowledge.scopes.ts`, made with `defineKnowledgeConfig()`. In CI, save the definitions with `--generate <file>` in the build, then apply that file with `--artifact <file> --yes` in a job that holds the organization API key. Add `--rollback` to apply only the changes that narrow access.
