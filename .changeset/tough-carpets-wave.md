---
'@mastra/server': patch
---

Fixed dataset items saving the signed-in user's details (`user`, `userPermissions` and `userRoles`) in their request context when auth is on. Experiments on these items now run with the context of the person who starts them, and editing only an item's input no longer replaces its request context.
