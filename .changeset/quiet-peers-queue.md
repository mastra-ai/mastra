---
'@mastra/code-sdk': patch
---

`agent_signal_send` now sends to any well-formed peer id without connecting first or waiting for a live discovery poll. Signals to a peer that is not running are stored as pending notifications and delivered when it next runs, if it reads the same notification storage; delivery is not guaranteed. Ids for a different agent than the session's own are refused. Peers seen in the last 60 seconds still count as present when one discovery poll misses them.
