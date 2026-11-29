---
'@mastra/playground-ui': patch
---

Dashboard tables, score widgets and charts reading traces or spans now say why the server refused their query. When the request fails with a 422 whose first issue carries a message, the card shows that message instead of "Couldn't load this data. Try again in a moment.", and drops the Retry button, since retrying gets the same refusal. Every other error keeps its existing behavior.
