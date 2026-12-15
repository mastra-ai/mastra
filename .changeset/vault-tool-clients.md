---
'@mastra/core': minor
'@mastra/server': minor
'@mastra/client-js': minor
'@mastra/platform': minor
---

Use `context.vault.fetch` in tools with automatic local sessions or a remote `PlatformVault` client. Register `VAULT_ROUTES` to let authenticated users create personal bearer token grants, list their metadata, and revoke them through `MastraClient`.

Manage personal grants with `vault.grants.create`, `list`, and `revoke` or `client.vault.grants`. Configure `PlatformVault` with an explicit proxy URL, host adapters such as `githubPlatformVault()`, and either `getGrant` or network-managed `egress: true`. Vault operations take named object parameters.
