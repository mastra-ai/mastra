---
'@mastra/factory': patch
---

Fixed Factory pushes to existing GitHub pull requests for followed Work cards. Pass the card UUID in `source_control_push_branch({ workItem: "<card UUID>" })` to fast-forward its PR branch without changing your session branch. The PR branch must be in the selected repository; pushes to fork branches are not supported.
