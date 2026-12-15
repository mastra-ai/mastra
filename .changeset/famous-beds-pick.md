---
'@mastra/core': patch
---

Fixed "Always allow" on a tool approval prompt being forgotten after a restart, an idle unload, or when another server picks up the session. The choice is now saved on the thread that asked, so tools in that category keep running without a prompt on that thread. Turning Auto-approve off clears these choices, and `session.revokeCategoryGrant(category)` removes one and resolves `true` if the thread had it. If a revoke cannot be saved, it rejects instead of reporting success. Turning Auto-approve off also rejects if the off setting or the cleared choices cannot be saved, since otherwise Auto-approve would turn back on after a reload. Auto-approve stays off on the current server either way. Saved permission rules are not changed by the click.

```ts
const revoked = await session.revokeCategoryGrant('execute');
```
