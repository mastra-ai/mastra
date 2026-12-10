---
'@mastra/factory': minor
---

Added the board-format migrations to the migrate command. `factory.migrate()` and `npm run migrate` now update the stored boards of every project, including projects no Factory Server has loaded since they were last changed:

- `0001_work_phase_runners`: runner skills, exit tool, tools and automatic start of the current Work board
- `0002_self_review_switch`: the retired self-review project switch, carried into each board
- `0003_auto_run_switch`: the retired auto-run project switch, carried into each board
- `0004_work_phase_outcomes`: outcomes on Work's Planning and Building phases
- `0005_review_outcomes`: review phases that end with outcomes instead of review tools

These are the same changes a project's first load applies. Both record the change on the project's boards, so whichever runs first updates the boards and the other leaves them as they are. Projects that a load already updated are recorded as done without being rewritten.

Until you run the command once, `prepare()` logs these five migrations as pending.

Fixed `--status` and `--dry-run` reporting a database that has never run the migrate command as up to date while listing its migrations as pending. They now report it as not up to date.
