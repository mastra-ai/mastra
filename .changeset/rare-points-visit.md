---
'@mastra/playground-ui': patch
---

Fixed experiment pages showing scorer ids instead of names. The results table, the result panel, the score panel and the compare page now show the scorer name, like the trace page. A scorer without a name still shows its id.

`CompareMetricsMenu` takes an optional `scoresById` to name the scorers it lists.
