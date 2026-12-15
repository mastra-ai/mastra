---
'@mastra/core': patch
---

**Evented workflows allow 5 deliveries by default.** When the pubsub reports no delivery cap, or reports `Infinity`, a step is now delivered up to 5 times before the run fails, instead of 3.

**A run's failure is published even after its step used every delivery.** On a pubsub with a delivery cap, the orchestration worker's subscription allows 2 deliveries past the step budget, so publishing the failure is retried if it fails, instead of the event being dropped and the run left `running`. A pubsub without a cap (`maxDeliveryAttempts: Infinity`) stays uncapped.

**Remote step requests that can't succeed fail on the first try.** With split workers, a `400`, `413`, or `422` from the step execution API fails the step right away instead of sending the same request again. Other errors, such as a `503` during a deploy, are still retried.
