---
'@mastra/core': patch
---

Fixed channel agents in reply mode posting a stray thread link and losing a tool call's arguments. When reply text was hidden and a run continued on another server or after a restart, the thread link step still ran: it added a link to the run's stream that never reached the chat thread, and the next tool call could be saved without its arguments. The thread link now stays off whenever the adapter hides reply text. Forked subagents also no longer add the thread link to their own answer.
