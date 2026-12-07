---
'@mastra/observability': patch
'@mastra/inngest': patch
'@mastra/core': patch
---

Agents on the evented engine now publish much less to the pubsub. In a turn of six model steps on a 300 KB thread, the workflow events went from 72 MB to 27 MB. A model step with 20 parallel tool calls went from 49 MB to 9 MB. Tracing exports are unchanged.\\n\\n- Only the agent's own run announces its end on the `workflows-finish` topic. Before, every model step also published its full result there, and every process read it and dropped it.\\n- Tool calls no longer carry a copy of the model step's span, which holds the whole prompt.\\n- On storage v2, step events no longer repeat the previous step's input or the values a step passed to `setState()`.\\n\\nPart of #27245 and #30236.
