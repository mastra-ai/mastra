---
'@mastra/core': patch
---

Fixed AgentController tool approval resolution so explicit Session tool and category policies, grants, and YOLO mode are applied consistently to approval-required calls while preserving the existing ask-by-default behavior for unconfigured tools. Parked approval reconciliation now retries failed dispatches and stops when the active thread changes during suspended-run discovery.
