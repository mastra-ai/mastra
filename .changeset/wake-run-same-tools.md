---
'@mastra/code-sdk': patch
---

Fixed runs woken by a notification or signal sending the model a different tool list and system prompt than a normal turn. A woken run now gets `ask_user`, `submit_plan` and the other controller tools, its mode's tool allowlist (plan mode hides the same tools), and its mode's instructions. Before, each wake rewrote the cached prompt prefix, and the next normal turn rewrote it back.
