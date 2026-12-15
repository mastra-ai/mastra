---
'mastra': patch
---

Improved CLI startup by loading command implementations only when they run, answering version and help requests without loading the command graph, and cloning templates directly with degit instead of spawning npx. Invalid numeric options and terminal escape sequences in diagnostics are now handled consistently.
