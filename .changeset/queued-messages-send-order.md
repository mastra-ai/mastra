---
'@mastra/core': patch
---

Fixed the order of messages queued through different servers while an evented agent run is busy. When two servers each held a message queued for the same thread, the next turn could read them, and save them to the thread, in reverse order. They now reach the model and the thread history in the order they were sent, as long as the servers' clocks agree on that order.
