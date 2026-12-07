---
'@mastra/core': patch
---

Agents on the evented engine now publish much less to the pubsub. In a turn of six model steps on a 300 KB thread, the workflow events went from 129 MB to 37 MB. A model step with 20 parallel tool calls went from 49 MB to 9 MB. Tracing exports are unchanged.

- Only the agent's own run announces its end on the `workflows-finish` topic. Before, every model step also published its full result there, and every process read it and dropped it.
- Tool calls no longer carry a copy of the model step's span, which holds the whole prompt.
- On storage v2, step events no longer repeat the previous step's input or the values a step passed to `setState()`.

Part of #27245 and #30236.
