---
'@mastra/core': patch
---

Fixed durable agents calling a tool's payload transform twice for each tool chunk when output processors are configured, which every agent with memory has. The transform now runs once per target again.
