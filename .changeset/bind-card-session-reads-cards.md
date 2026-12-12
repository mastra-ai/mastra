---
'@mastra/react': patch
---

`useUpdateWorkItemMutation` now re-reads a session's cards whenever a patch changes the card's `sessions`, and resolves only once that read is done. Before, it marked them stale and resolved at once. So `useBindCardSession`, which updates the card through it, now resolves with the session's cards already cached, and a thread opened right after a bind no longer shows its card panel loading. A failed re-read doesn't fail the update.
