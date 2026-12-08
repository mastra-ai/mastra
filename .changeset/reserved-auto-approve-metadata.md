---
'@mastra/server': patch
---

The `yolo` and `smartEditing` thread metadata keys are now reserved, so the Auto-approve and smart editing settings that sessions save on their threads are not exposed as session tags. The memory thread routes also ignore client-supplied `yolo` and `smartEditing` metadata and keep the stored values, the same way they already handle `permissionRules`, so a thread metadata write cannot turn Auto-approve on for a session.
