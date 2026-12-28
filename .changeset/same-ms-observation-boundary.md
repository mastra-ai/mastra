---
'@mastra/memory': patch
---

Fixed Observational Memory dropping a message saved in the same millisecond as the last observed message. The message is now kept in the agent's context until it is observed. This also works when the observation record lists no message IDs, for example after cloning a thread.

Async buffering no longer calls the Observer when the only unobserved messages are from that millisecond. Storage refused the result, so the call was wasted. The messages are observed together with the next newer message.
