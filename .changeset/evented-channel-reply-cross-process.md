---
'@mastra/core': patch
---

Fixed chat replies from evented agents when a run's steps run on more than one server, for example during a deploy or with several replicas. When a `reply_in_thread` call fails, the reply text streamed into the thread while the model was writing it is now removed, instead of staying in the thread while the call is recorded as failed. When the reply is posted by a different server than the one that streamed it, the streamed preview is removed so the reply appears once. On a single server, a call that fails validation now also has its streamed text removed; the model's answer is posted instead.
