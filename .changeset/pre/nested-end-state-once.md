---
'@mastra/core': patch
---

Reduced how much a nested workflow run publishes when it ends on the evented engine with `storageVersion: 2`. The end event used to carry the run's whole state twice. It now carries the changes since the state the run last stored, which is usually nothing. For an evented or durable agent the state holds the conversation, so this was a full copy of the transcript twice per model step. In a 20-step turn with a 200 KB transcript, the `workflows` topic goes from 33.9 MB to 17.1 MB.

A copy of a nested run's end that arrives after the run was deleted (for example a broker redelivery once the end was handled) no longer hands its result to the parent workflow a second time.

**Rolling upgrades:** while workers on an older release still run, such a late copy can reach one of them. That worker reports the nested run's final state as `{}` in the nested run's finish event: to `onWorkflowTerminal`, and on the `workflows-finish` topic unless the workflow sets `publishNestedFinish: false`. This applies only to nested workflows that don't keep their snapshot on success, such as an agent's model steps. The parent workflow's state and result are not affected. Once every worker runs this release, it no longer happens.

Related to #30236.
