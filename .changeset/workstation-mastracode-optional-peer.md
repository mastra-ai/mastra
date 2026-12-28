---
'@mastra/workstation': patch
---

Mastra Code is now an optional peer dependency of `@mastra/workstation`, so installing the `mastra` CLI no longer pulls in Mastra Code and its dependencies. To use the Workstation's Mastra Code section, install it separately with `npm install mastracode`. If it isn't installed, opening Mastra Code shows a message with that install command.
