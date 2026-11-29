---
'@mastra/playground-ui': patch
---

Dashboard charts, tables and score cards now say why the server refused their query instead of "Couldn't load this data. Try again in a moment." When a request answers 422 with `issues`, such as an organization-wide span chart over the 14 days it reads at once, the card shows the first issue's message and no Retry button, since retrying gets the same refusal. Other failures keep the generic message and Retry.
