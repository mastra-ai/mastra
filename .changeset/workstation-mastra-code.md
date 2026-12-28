---
'mastra': patch
'@mastra/workstation': patch
'@mastra/platform': patch
---

`mastra workstation` now runs Mastra Code on your machine as its default **Mastra Code** section, replacing the built-in Operator assistant and its sandbox coding runs. Mastra Code works on your local files with all of its commands, plans, approvals, skills and plugins, adds the open project's Platform tools (agents, delegation, traces and failure diagnosis, infrastructure, knowledge, memory and connections), and runs on whatever models your Mastra Code is set up with. Ctrl+\ hands the keys back to the rail while it keeps running, and `f` in Traces or Fleet drafts a diagnosis prompt in its input. Neovim in the project's sandbox stays on Ctrl+E, and Ctrl+D diffs Neovim's working directory.

`@mastra/workstation` takes `mastraCode` and `editor` options in place of `assistant`, and exports `runMastraCode()` and `takeMastraCodeLaunch()` for the process the Workstation starts. `@mastra/platform` exports `createWorkstationTools()`, the Platform tools Operator used, for any agent.
