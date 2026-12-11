---
'@mastra/code-sdk': patch
---

Fixed notification and scheduled wake runs failing with `Call-time toolsets tool(s) "ask_user", "submit_plan" are not available` when a step of the woken run ran on another process, such as a separate worker in a multi-process deployment. Wakes now carry the same run binding as normal turns, so another process can rebuild the session's tools.
