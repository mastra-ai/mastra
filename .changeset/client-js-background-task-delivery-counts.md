---
'@mastra/client-js': patch
---

Background task responses include `deliveryAttempts` and `maxDeliveryAttempts`, `deliveryAttempts` is the delivery the task's current attempt is on. It starts at 1 and goes up each time another worker takes over an attempt a crashed worker lost. `maxDeliveryAttempts` is the limit, after which the task fails. Both are unset on tasks created before the server upgraded.

```ts
const task = await client.getBackgroundTask(taskId);

if (task.deliveryAttempts !== undefined && task.maxDeliveryAttempts !== undefined) {
  console.log(`Delivery ${task.deliveryAttempts} of ${task.maxDeliveryAttempts}`);
}
```
