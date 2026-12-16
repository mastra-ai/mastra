---
'@mastra/workstation': minor
'mastra': patch
---

Refined the Workstation's copy, navigation and feedback. Every section names keys the same way (Ctrl+R refreshes everywhere; each section's hint says where Esc goes), calls a conversation with an agent a thread, and drops instructions like "press r". Operator's empty thread greets you by name (the new `userName` option on `launchWorkstation()`, which `mastra workstation` fills from your saved login) and names the organization and project it works in. The working row names the tool in flight, or says it is awaiting your `y`/`n`. Ctrl+K lists every managed agent and opens on the jump you last made from the current section. Neovim's Follow label reads **Follow on ↳** after a coding run moves it to a new file, until your next keystroke.
