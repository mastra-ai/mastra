---
'@mastra/client-js': minor
---

`factory.intakeOrder()` and `factory.setIntakeOrder()` follow the Factory's removal of the `route-list` evaluator. `IntakeOrderResponse` no longer has `evaluator`, `evaluatorSource`, `projectEvaluator` or `comparison`. `IntakeOrderBody` requires `boardKeys` and no longer takes `evaluator`. The intake dry-run and test responses no longer have `evaluator`. Recorded intake decisions keep theirs.
