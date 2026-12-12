---
'@mastra/core': minor
'@mastra/server': minor
'@mastra/client-js': minor
'@mastra/platform': minor
---

Use `context.vault.fetch` in tools with automatic local sessions or a remote `PlatformVault` client. Register `VAULT_ROUTES` to let authenticated users create personal bearer token grants, list their metadata, and revoke them through `MastraClient`.

Manage personal grants with `vault.grants.create`, `list`, and `revoke` or `client.vault.grants`. Use `new PlatformVault()` in Vault-enabled sandboxes. Vault operations take named object parameters.
