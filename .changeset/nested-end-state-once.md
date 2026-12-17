---
'@mastra/core': patch
---

Reduced how much a nested workflow run publishes when it ends on the evented engine with `storageVersion: 2`. The end event used to carry the run's whole state twice. It now carries the changes since the state the run last stored, which is usually nothing. For an evented or durable agent the state holds the conversation, so this was a full copy of the transcript twice per model step. In a 20-step turn with a 200 KB transcript, the `workflows` topic goes from 33.9 MB to 17.1 MB.

A copy of a nested run's end that arrives after the run was deleted (for example a broker redelivery once the end was handled) no longer hands its result to the parent workflow a second time.

Related to #30236.
