---
'@mastra/playground-ui': patch
---

Factory's session panel subject, overview and card stage bar now live in `@mastra/playground-ui/domains/factory`. They read the card, repository and pull request subscriptions from the session host, so any host can draw the same panel.
