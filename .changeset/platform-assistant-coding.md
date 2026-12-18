---
'@mastra/platform': minor
---

The Workstation assistant is now named Operator, and can run coding tasks: pass `coding`, a `WorkstationCodingHost`, to `project.getAssistant()` and it gains `start_coding_task`, `list_coding_runs` and `stop_coding_task`. Starting and stopping a run ask through `confirm` like every other change; what the host reports is redacted before it reaches the model. The assistant also exposes the Gateway base URL it uses as `gatewayUrl`.
