---
'@mastra/core': patch
---

Fixed tool approval cards that sometimes never posted in Slack and other channels when an evented agent ran on more than one worker. If the step that asked for approval ran on a different worker than the one that started the run, the run paused but no Approve/Deny card appeared, leaving the thread on "is working…". The card now posts once, and clicking Approve or Deny resumes the run and replies in the thread.

On more than one worker, a reply that was already streaming when the run paused for approval is now taken back at the pause and posted in full after Approve, the same as on a single worker. Previously the partial reply stayed in the thread.

A tool approval that can't be shown in a channel is now logged as a warning instead of disappearing silently, as is a channel thread whose platform isn't configured or initialized on the worker trying to post to it.
