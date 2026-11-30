---
'@mastra/playground-ui': minor
---

Factory cards now say why their board run gave up on them. A card whose phase run failed shows the run's reason (for example "Agent run ended in error") in place of the generic failure, the card panel takes an `automation` section from its host (`CardPanelHost.cardRunState`), and card activity shows "Needed attention" entries with their reason.
