---
'@mastra/workstation': patch
---

Fleet now leads with what's stuck. **Blocked** lists threads waiting on you (a tool to approve, or a paused run), then threads waiting on another agent's reply, then those another agent waits on, each with how long it has waited. **Threads** shows which threads talk to which: a thread another agent asked something hangs under the thread that asked, with the request and whether it was answered. The agent table stays below, compact, and now marks agents that need you. The flat activity feed is gone.
