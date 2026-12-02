---
'mastra': patch
---

Require explicit permissions when creating API tokens to prevent accidentally minting a member-access key. Use `mastra auth tokens create ci --permissions agents:read` instead of omitting permissions or using the singular `--permission` flag. Add `--projects project_1,project_2` to restrict the token to selected projects. Preserve actionable Platform errors when token creation is rejected.
