---
'@mastra/playground-ui': minor
---

Factory's session panel subject, overview and card stage bar now live in `@mastra/playground-ui/domains/factory`. They read the card, repository and pull request subscriptions from the session host, so any host can draw the same panel.

A host that provides `useSessionCard` now returns a `SessionCardState`: the card, the session's other cards, the boards they sit on, and loading and failure flags for each. A host that provides `useSessionRepository` returns a `SessionRepositoryState`: the repository, its change-request provider, and loading and failure flags.
