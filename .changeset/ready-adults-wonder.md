---
'@mastra/core': minor
---

Added `Session.getMemory()` to resolve effective memory for the current thread, resource, mode, and settings without starting an agent run. Previously, preparation required host-specific request-context wiring. Now hosts can prepare memory before their first message:

```typescript
const memory = await session.getMemory();
```
