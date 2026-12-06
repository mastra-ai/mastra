---
'@mastra/core': patch
---

Fixed `new Agent({ mastra, inputProcessors, outputProcessors })` so the processors get the Mastra instance. Before, the agent registered with Mastra before it stored its processors, so a processor that reads storage or observability from Mastra (for example a cost guard) ran without it.
