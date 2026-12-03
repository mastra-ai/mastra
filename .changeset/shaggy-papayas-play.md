---
'@mastra/playground-ui': patch
'@mastra/react': patch
---

Added shared card session views to the Factory domain: `CardSessionFrame` shows a card's stage bar and card panel above its session, and `CardDraftView` opens a card draft when the card has no session yet. Any Factory host can now render the card session flow by supplying its own routing, identity and data.
