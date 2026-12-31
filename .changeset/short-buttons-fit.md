---
'@mastra/core': patch
---

Fixed tool approval cards that never appeared on Discord when the tool's name and arguments were long, such as `execute_command` with `pnpm test --filter foo`. The run then waited for an approval nobody could give. The card still shows the arguments, and Approve and Deny work as before.

If your own `toolDisplay` function builds the card with `formatToolApproval` or `renderBuiltInToolEvent`, pass its `platform` as the new last argument to get this fix on Discord.
