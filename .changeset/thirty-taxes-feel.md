---
'@mastra/core': patch
---

Fixed experiments on dataset items made with "Save full conversation to dataset". On an agent with memory, every item failed with "Received input message with wrong threadId", because the saved messages still named their chat. Experiments now run the conversation in the experiment's own thread.
