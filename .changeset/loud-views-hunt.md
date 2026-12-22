---
'@mastra/core': patch
---

Fixed tool approval cards that sometimes never posted in Slack and other channels when an evented agent ran on more than one worker. If the step that asked for approval ran on a different worker than the one that started the run, the run paused but no Approve/Deny card appeared, leaving the thread on "is working…". The card now posts once, and clicking Approve or Deny resumes the run and replies in the thread.
