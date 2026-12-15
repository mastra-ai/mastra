---
'@mastra/server': patch
---

Background task responses include `deliveryAttempts` and `maxDeliveryAttempts`, so you can see how many times a task's current attempt was lost to a crashed worker. Both are omitted for tasks created before the upgrade.

```sh
curl http://localhost:4111/api/background-tasks/$TASK_ID
# { "id": "...", "status": "running", "retryCount": 0, "deliveryAttempts": 2, "maxDeliveryAttempts": 5, ... }
```
