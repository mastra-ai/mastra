---
'@mastra/google-cloud-pubsub': patch
---

Subscriptions the pubsub creates now wait before redelivering a nacked message, starting at 1 second and growing to 30 seconds, so a brief outage of a service a handler depends on doesn't use up its delivery attempts within milliseconds. Existing subscriptions keep their retry policy. Update them with:

```bash
gcloud pubsub subscriptions update workflows-mastra-orchestration --min-retry-delay=1s --max-retry-delay=30s
```
