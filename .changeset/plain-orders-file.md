---
'@mastra/factory': minor
'@mastra/playground-ui': minor
---

Every project now files new items by its intake order. The older `route-list` evaluator, which filed an item no intake rule took on the default board's first phase, is removed, and `FACTORY_INTAKE_EVALUATOR` is no longer read (Factory logs a warning when it is set).

**What changes on upgrade:** a project that was still on `route-list` now leaves an item no rule takes Not routed instead of filing it on the default board. Before upgrading, check each such project with `GET /web/factory/projects/:id/intake-order` and its rules, and keep a catch-all rule (such as `Everything else goes to Work › Intake`) where unmatched items should still get a card. Not routed items show in the decision log, where Route again files them once a rule takes them.

**API:** `GET .../intake-order` no longer returns `evaluator`, `evaluatorSource`, `projectEvaluator` or `comparison`, and `PUT .../intake-order` requires `boardKeys` and refuses the `evaluator` field with `invalid_intake_route` (422). Dry-run and test responses no longer carry `evaluator`. Recorded intake decisions keep their `evaluator` so older `route-list` decisions still read.

**Studio:** the routing page drops the route-list notices, comparison line and the `routeList` prop.
