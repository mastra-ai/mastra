---
'@mastra/factory': patch
---

Fixed Factory pushes to existing GitHub pull requests for followed Work cards. Pass the card UUID in `source_control_push_branch({ workItem: "<card UUID>" })` to fast-forward its PR branch without changing your session branch.
