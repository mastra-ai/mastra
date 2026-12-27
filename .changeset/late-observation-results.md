---
'@mastra/memory': patch
---

Observational Memory now checks for results of tool calls observed while they were still pending. Later turns can use the result even if another run already moved observation past the original message. Each thread tracks up to 50 pending calls. This does not recover calls observed before the upgrade.
