---
'@mastra/factory': minor
---

Added `0008_intake_routes` to the migrate command. `factory.migrate()` and `npm run migrate` now bring every project's intake rules up to date, including projects whose rules no one has opened since they were last changed. The migration writes the checks rules used to keep out of sight into their conditions, switches off rules that joined a pull request to its issue's card, and adds the default rules a project doesn't have yet. An enabled rule whose conditions are too long to take the checks is switched off and named in the project's intake decisions; shorten its conditions and switch it back on. A board already at its rule limit skips such a rule but records it as added, so a later run won't add it; add it by hand if the board needs it.

These are the same changes a project's first rule read makes. Both record them on the project, so whichever runs first updates the rules and the other leaves them as they are. A default rule an admin deleted is never added back. Projects whose rules were never read get the current default rules.

```ts
const report = await factory.migrate()
if (!report.complete) console.log(report.entries.filter(entry => entry.status !== 'done'))
```
