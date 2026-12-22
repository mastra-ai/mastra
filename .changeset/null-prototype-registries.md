---
'@mastra/core': patch
---

Fixed processors, agents, tools, and other Mastra registry entries being silently skipped or rejected when registered under names that exist on `Object.prototype`, such as `toString`, `constructor`, or `__proto__`.
