---
'@mastra/factory': patch
---

Fixed Factory review runs posting the same review over and over. When a review phase ended by publishing its review, Factory kept telling the agent to start a new review pass on the same head, so a single run could approve a pull request many times. The agent is now told its pass is complete once the review it published has ended the phase.
