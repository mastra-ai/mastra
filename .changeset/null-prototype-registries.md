---
'@mastra/core': patch
---

Fixed processors, agents, tools, and other Mastra registry entries being silently skipped when registered under names every JavaScript object inherits, such as `toString` or `constructor`. Looking up one of these names without registering it now reports that it was not found, and dynamic workflow validation no longer treats it as registered.

Registering anything under the name `__proto__` now throws a clear error instead of being silently ignored.
