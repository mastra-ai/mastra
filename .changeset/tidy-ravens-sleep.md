---
'@mastra/temporal': patch
---

`.sleepUntil()` now invokes a named deadline activity whose id also looks like a date (for example `jan1`). Before, the identifier was emitted as a bare string, so the runtime parsed it as a literal deadline, the activity was never invoked and the sleep ended immediately. Fixes #31830

Workflow runs started before the upgrade keep the behavior their history recorded: replaying one still sleeps to the deadline its identifier used to resolve to, so a deployment does not strand in-flight runs. Rebuild and restart the Worker to pick the fix up; no history migration or Worker build versioning is required.
