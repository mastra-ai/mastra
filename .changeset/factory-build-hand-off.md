---
'@mastra/factory': minor
---

Work's builder now hands its change request to Review with the new `source_control_hand_off_change_request` session tool. With no change request open, it opens one from the pushed head. When Review sent the card back and the change request is still open, it comments on it instead, saying what changed, which review points were addressed and which checks ran, so reviewers see what the new push fixes.

Building on new Work boards grants the tool beside `source_control_create_change_request`. Stored Work boards whose Building granted `source_control_create_change_request` get the grant once (`work-build-hand-off-v1`).
