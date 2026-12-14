---
'@mastra/core': patch
---

Agents with a dynamic workspace or memory resolve each of them once per tool assembly instead of once per tool source, so preparing a run makes fewer calls to slow resolvers. Within one tool assembly the workspace and memory are resolved at first use, and later request context changes in the same assembly do not change them. Tools from the `tools` function now get the memory resolved after that function ran.
