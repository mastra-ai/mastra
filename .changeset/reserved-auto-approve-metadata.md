---
'@mastra/server': patch
---

The `sessionPreferences` and `sessionPreferencesOwner` thread metadata keys are now reserved, so the Auto-approve and smart editing settings that sessions save on their threads are not exposed as session tags. The memory thread routes also ignore client-supplied values for these keys and keep the stored ones, the same way they already handle `permissionRules`, so a thread metadata write cannot turn Auto-approve on for a session.
