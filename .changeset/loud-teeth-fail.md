---
'@mastra/factory': patch
---

Improved agent run start time on Factories with Platform credentials. Factory now reuses the Mastra Alerts connection and each person's linked GitHub account instead of asking the Platform on every run start, and loads integration tools at the same time.

- A Mastra Alerts connect or disconnect made on another Factory process shows in runs within 2 minutes. If the Platform is failing, the last answer is used for up to 10 minutes.
- A GitHub account linked or unlinked in the last 10 minutes may be missing from, or still named in, the assignee hint the agent gets. If the Platform is failing, the last answer is used for up to 15 minutes. Opening a pull request always checks the account fresh.
- A failed GitHub account lookup is no longer remembered, and is logged with the user it was for.
