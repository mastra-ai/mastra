---
'@mastra/server': patch
'@mastra/code-sdk': patch
'mastracode': patch
'@mastra/core': patch
---

Fixed "Always allow" on a tool approval prompt being forgotten after a restart, an idle unload, or when another server picks up the session. The choice is now saved on the thread that asked, so tools in that category keep running without a prompt on that thread. Turning auto-approve off clears these choices, and `session.revokeCategoryGrant(category)` removes one and resolves `true` if the thread had it. Saved permission rules are not changed by the click.
