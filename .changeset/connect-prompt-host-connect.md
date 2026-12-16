---
'@mastra/playground-ui': minor
---

Added a `connectPrompt` chat feature so a host can run its own connect flow from the connect-account card. When set, the card's Connect calls `connectPrompt.connect(provider)` instead of opening the vendor's connect window; `active` resumes a paused call, and `cancelled` leaves it waiting. `connectPrompt.isConnected(providerId)` marks providers the host knows are connected, such as after a sign-in that reloaded the page.
