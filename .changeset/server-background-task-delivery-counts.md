---
'@mastra/server': patch
---

Background task responses include `deliveryAttempts` and `maxDeliveryAttempts`, `deliveryAttempts` is the delivery the task's current attempt is on. It starts at 1 and goes up each time another worker takes over an attempt a crashed worker lost. `maxDeliveryAttempts` is the limit, after which the task fails. Both are omitted for tasks created before the upgrade.

```sh
curl http://localhost:4111/api/background-tasks/$TASK_ID
# { "id": "...", "status": "running", "retryCount": 0, "deliveryAttempts": 2, "maxDeliveryAttempts": 5, ... }
```
