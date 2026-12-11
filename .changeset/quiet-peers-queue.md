---
'@mastra/code-sdk': patch
---

`agent_signal_send` now sends to any well-formed peer id without connecting first or waiting for a live discovery poll. Signals to a peer that is not running are queued and delivered when it next runs. Peers seen in the last 60 seconds still count as present when one discovery poll misses them.
