---
'@mastra/core': patch
---

Fixed `execute_command` reporting success for a failed command when a long pipeline ends in `| tail` and the default shell is an older `dash`, as on Debian and Ubuntu. Fixes #31895.
