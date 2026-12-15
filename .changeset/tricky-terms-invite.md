---
'mastra': patch
---

Add optional `--permissions` (comma-separated and repeatable) and `--projects` flags to API token creation. The existing `--permission` alias remains supported. Name-only creation sends no permissions or project restrictions, and the CLI does not add permission defaults. The platform validates and applies the requested scope; restricted project access requires explicit permissions. Keep the existing revoke-on-missing-permissions protection for explicitly requested grants.

For a deployment token scoped to a project:

```bash
mastra auth tokens create ci-deploy --permissions org:read,deploys:write --projects project_1
```
