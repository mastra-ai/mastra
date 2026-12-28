---
'@mastra/workstation': patch
'mastra': patch
---

Improved the Workstation's agents, observability and environment navigation:

- Added **Logs** and **Scores** to the sidebar. Scores lists the project's scorer results, and `s` in Traces opens a trace's scores.
- An open agent now shows a row of every agent, so a click switches agents, or goes back to the agent list or Fleet, without leaving the view first.
- A click on a thread in an open agent's thread list opens it, and a click on **+ New thread** starts one; the mouse wheel moves through the list.
- Environments are picked in place: a row of environment chips over Traces, Logs, Scores and Infrastructure switches with one click (`e` moves to the next), and environment-scoped Infrastructure categories list the environments to choose from instead of asking for Ctrl+K.
- Connecting an account no longer fails with "Connection not found" while the Platform is still finishing the sign-in.
- Knowledge, file systems and browser sessions read with a Platform organization API key, since those services refuse a CLI sign-in: `k` in any of them enters one, shared between them and kept per organization in `~/.mastra/workstation-api-keys.json`. Without one they explain what's needed instead of reporting "Signed out".
- **+ Connect account** follows the Platform's flow: typing filters the provider list, a project can link an account the organization already has instead of signing in again, and signing in opens the browser (the link is still shown, and `o` opens it again). When the Platform wants a recent sign-in before connections change, the Workstation says so instead of failing with "Unauthorized".
- Observability and Infrastructure draw charts over their lists (`g` hides them): a trace pulse with activity, failures, latency percentiles and busiest agents; per-trace duration bars; span timing bars and a full-width waterfall (`w`) in a trace; logs by level with the loudest repeated message and a level filter (`v`); per-scorer averages, meters and trends; and an Infrastructure health bar, a history track placing each item by when it happened, and deploy progress.
- A span's details show where its time went: its children by kind of work, and the time it spent itself.
- Datasets chart each experiment's pass rate over time, with a pass meter and the change from the run before; an experiment's results show their outcomes and how long they took, with each result against the median.
- Memory charts thread activity by end user and a conversation's turns by role and length; Knowledge browses its pages like a file explorer, a tree with scopes open and every level a key away, with the selected page previewed beside it, maps sources by size, when pages were written and by whom, draws each page's neighborhood (ancestors, children, related pages, citations, notes), and charts its activity and importer runs; Connect sums up a scope's accounts and which need reauthorizing.
- File systems size each file against the biggest on the page and sum up a directory by file type; Environments mark the one in use and show variable names as chips.
- An empty result that is good news, such as no failed traces or no error logs, says so.

The sandbox editor starts Neovim with a Workstation profile: the Platform editor's code colors, completion as you type, a file explorer with git status, a file finder and project search, changes against `HEAD` in the sign column with preview, undo and line blame, and a welcome screen listing the keys (`␣?`). Your own Neovim config still loads after it. `␣a` sends the selected code, with its file and lines, to Mastra Code's prompt for a question.

Ctrl+O in an agent's thread opens Neovim in the sandbox the agent works in for that thread, without starting one when it has none yet; `␣a` there asks the agent about the picked lines in its own thread. Sandboxes are reached with the organization API key, and a sandbox that can't download Neovim (agent sandboxes don't reach GitHub) gets the pinned release from this machine, checked against its digest.

Ctrl+F or `/files` in an agent's thread follows what it changes on its sandbox's disk: every file that differs from the last commit, newest first with its lines added and removed, and each as a colored diff at its real line numbers. It reads the disk again when a tool finishes and every few seconds, so files a shell command wrote show up too, and stays on the file written last while live.

Mastra Code in the Workstation connects to the Platform's MCP server as `mastra-platform`, signed in as you, for trace and span queries and aggregates, logs, score and metric analysis, dashboards, Knowledge pages and deploys.

An agent's thread no longer shows **Running** or a working row while nothing runs: output and outcomes its stream replays from runs that ended, or lost their process, fill in tool results without restarting the working row, a stale failure no longer marks an idle thread **Run failed**, replayed text isn't shown twice, and a call left without a result says `no result`. Context the Platform gives the agent shows as quiet one-line rows, notes from other agents as cards naming the sender, and the thread list's marker stays on the open thread when the list reorders. Tab-separated tool output (such as `gh` results) no longer overflows the pane and scrolls the whole screen, leaving duplicated rows; the mouse wheel scrolls a thread, and a thread scrolled back stays put while a reply arrives.

An agent's configuration no longer calls a skill gone because its name is its id, and the open agent's footer names Ctrl+E for its configuration.
