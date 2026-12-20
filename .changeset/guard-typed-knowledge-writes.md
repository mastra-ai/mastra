---
'@mastra/platform': patch
---

`PlatformKnowledge` sends typed page writes only to operations that validate properties on the server. If the service lacks the operation, the SDK throws `KnowledgeUnsupportedCapabilityError` instead of retrying an ordinary write. Ordinary page reads still work on older services.
