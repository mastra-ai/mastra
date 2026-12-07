---
'@mastra/factory': patch
---

Fixed a card's kickoff reaching the agent two or three times when its run was started while the session was still busy. The agent now gets the kickoff once, after the run in flight ends.
