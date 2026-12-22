---
'@mastra/core': patch
---

Fixed `requestCredentialTool` hiding a missing Vault. Without `vault` on `Mastra`, the tool call now fails with an error that says how to fix it, instead of returning an `unavailable` result.
