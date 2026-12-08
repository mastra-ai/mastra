---
'@mastra/playground-ui': patch
---

Fixed dashboard card tooltips. The Create alert button now names the card's title when its only view isn't shown as a tab (single-view cards, or cards that expand elsewhere), instead of a view name the card never displays. The Create alert and Expand tooltips now say just the action, so long card titles no longer stretch them across the page; screen readers still hear the full name. `MetricsCard.Action` takes an optional `tooltip` for this.
