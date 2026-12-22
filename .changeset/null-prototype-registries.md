---
'@mastra/core': patch
---

Fixed processors, agents, tools, and other Mastra registry entries being silently skipped or rejected when registered under names that exist on `Object.prototype`, such as `toString`, `constructor`, or `__proto__`.

`mastra.getChannels()` now reports agents registered under such names, and dynamic workflow validation no longer accepts an unregistered tool, agent, classifier, or workflow id like `toString` as if it were registered.
