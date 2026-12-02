---
'@mastra/evals': patch
---

Fixed `ordering: 'unordered'` trajectory scores that changed with the order of the expected steps. When one expected step gives only a tool name and another also gives its arguments, both now match when the agent made both calls, in any order.
