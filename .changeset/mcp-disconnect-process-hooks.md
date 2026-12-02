---
'@mastra/mcp': patch
---

Fixes #29547.

Fixed process hooks outliving `disconnect()`. Once any client registered the default hooks, the signal and exit listeners stayed in place after the last client disconnected, so a later `SIGTERM` ended the process before the host could finish its own shutdown handler. The default hooks are now shared and reference-counted: the first client to register them installs them, the last to disconnect removes them, and a connected client still disconnects its servers and ends the process on `SIGTERM`/`SIGINT` as before.
