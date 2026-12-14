---
'mastra': patch
---

Require explicit permissions when creating API tokens. Use `mastra auth tokens create ci --permissions agents:read` and select the grants needed by your workload. The legacy `--permission` spelling remains supported with the same nonempty validation. Add `--projects project_1,project_2` to request access to selected projects. The platform applies the token's scope. Preserve actionable platform errors when token creation is rejected.

Update existing token creation scripts to include the permissions the workload needs. For a deployment token:

```bash
# Before
mastra auth tokens create ci-deploy

# After
mastra auth tokens create ci-deploy --permissions org:read,deploys:write
```
