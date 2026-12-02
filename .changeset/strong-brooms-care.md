---
'@mastra/playground-ui': minor
---

Added a shared Factory New board form. `NewBoardForm`, `NewBoardAdminOnlyNotice` and the `useNewBoard` data hook are now exported from `@mastra/playground-ui/domains/factory`, so every Factory host shows the same form. The host decides what an unknown permission shows, where Cancel goes and what opens once the board exists.
