---
'@mastra/google-cloud-pubsub': patch
---

Fixed a workflow step running twice when its instance unsubscribes while the step is still running, for example during shutdown. The events a subscriber in a group is still handling now stay with it until it acknowledges them, for up to 60 minutes. Before, unsubscribing gave them to another subscriber of the group right away, which started the same step again.
