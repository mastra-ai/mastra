---
'@mastra/factory': patch
---

Moving a Factory card into Canceled, or into another phase that starts a run, now stops the card's run even when another process is running it. Hosts without an Agent Controller can stop a card's runs with the new `stopCardRuns`, which stops each seat's run through its agent thread.
