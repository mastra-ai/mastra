---
'@mastra/client-js': patch
---

Background task responses include `deliveryAttempts` and `maxDeliveryAttempts`, so you can see how many times a task's current attempt was lost to a crashed worker. Both are unset on tasks created before the server upgraded.

```ts
const task = await client.getBackgroundTask(taskId);

if (task.maxDeliveryAttempts !== undefined) {
  console.log(`Delivery ${task.deliveryAttempts} of ${task.maxDeliveryAttempts}`);
}
```
