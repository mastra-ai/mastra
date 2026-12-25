---
'@mastra/core': patch
---

Fixed a leftover "running" tool card in channel threads (for example in Slack) when one process posted the card and another rendered the tool's outcome. The process that renders the outcome now removes the other process's running card. This needs a server cache every process shares, such as Redis. Without one, the card is left as before.
