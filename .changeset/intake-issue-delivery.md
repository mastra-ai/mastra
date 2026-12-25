---
'@mastra/factory': minor
---

GitHub issue webhooks now acknowledge durable acceptance before processing. Use PostgreSQL or libSQL workflow storage with guarded deletion. If your worker host uses an allowlist, add `factory-intake` and `orchestration` before upgrading.
