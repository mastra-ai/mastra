---
'@mastra/factory': minor
---

Added the board-format migrations to the migrate command. `factory.migrate()` and `npm run migrate` now update the stored boards of every project, including projects no Factory Server has loaded since they were last changed:

- `0001_work_phase_runners`: runner skills, exit tool, tools and automatic start of the current Work board
- `0002_self_review_switch`: the retired self-review project switch, carried into each board
- `0003_auto_run_switch`: the retired auto-run project switch, carried into each board
- `0004_work_phase_outcomes`: outcomes on Work's Planning and Building phases
- `0005_review_outcomes`: review phases that end with outcomes instead of review tools
- `0006_work_review_tools`: the tools a new Work board grants its PR review phase
- `0007_work_build_hand_off`: the hand-off tool beside the create tool in Work's Building phase

```ts
const report = await factory.migrate();
if (!report.complete) console.warn(report.entries.filter(entry => entry.status !== 'done'));
```

These are the same changes a project's first load applies. Both record the change on the project's boards, so whichever runs first updates the boards and the other leaves them as they are. Projects that a load already updated are recorded as done without being rewritten.

Until you run the command once, `prepare()` logs these seven migrations as pending.

While Factory is still copying cards from before the work-item split, `0002_self_review_switch` is `blocked` for the projects it can't check yet, and the command exits with `2`. Run it again once the copy finishes. `migrateFactoryStorage()` doesn't know the boards your app declares in code, so it also leaves `0002` blocked where it would change a board that isn't one of Factory's own; `factory.migrate()` finishes it.
