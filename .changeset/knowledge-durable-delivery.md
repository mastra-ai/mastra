---
'@mastra/core': minor
---

Add opt-in transactional delivery to coordinated Knowledge writes. Use `knowledgeInbox` for authorized subscriptions, direct notifications and high-water replay after retention gaps. `KnowledgeSignalProvider` supports explicit active and idle policies, three wake attempts per entry and correlated feedback suppression. Existing writes are unchanged. Delivery requires a coordination ledger.
