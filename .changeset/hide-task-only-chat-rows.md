---
'@mastra/playground-ui': patch
---

Agent chat no longer draws empty bubbles for task list updates. Stored task-list signals and replies that only call task tools now render nothing, since the task panel already shows them.
