---
'@mastra/core': patch
---

Knowledge host writes (`upsertPage`, `movePage` and note stamps) now place a new scope under its `belongsTo` parent when the written address fully binds that parent. The host also creates the parent scope if it doesn't exist yet. Before, such a scope had no parent until an agent run that held the parent wrote to it. A parent that needs a parameter the address lacks still waits for a run. These parents only place the scope: a `none` rule naming them does not refuse the host's write.
