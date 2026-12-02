---
'mastra': patch
---

Require explicit permissions when creating API tokens to prevent accidentally minting a member-access key. Use `mastra auth tokens create ci --permissions agents:read` and select the grants needed by your workload. The legacy `--permission` spelling remains supported with the same nonempty validation. Add `--projects project_1,project_2` to restrict the token to selected projects. The CLI verifies the issued key's project restrictions before displaying its secret and revokes keys whose scope cannot be confirmed. Preserve actionable Platform errors when token creation is rejected.
