---
"@mastra/core": patch
---

Fixed channel approval cards (for example in Slack) staying on "Approved by … / Running" after the tool finished, when one process posted the card and another rendered the run's output. The approved card now shows the tool's result or error, even when the tool finishes before the card's "Approved by …" edit lands. With `toolDisplay: 'timeline'` or `'grouped'`, the approved card now also shows whether the call completed.
