---
'@mastra/core': patch
---

Fixed the channel reply reminder firing once per server on runs that span several servers, and firing right after the agent had posted when observational memory is on. A run now gets one reminder after five minutes without a reply, however many servers run its steps.
