---
'@mastra/core': patch
---

Fixed tool approval cards that never appeared on Discord when the tool's name and arguments were long, such as `execute_command` with `pnpm test --filter foo`. The run then waited for an approval nobody could give. This also covers custom cards returned by `formatToolApproval`.
