---
'@mastra/playground-ui': minor
---

Added a grouped tool picker for Factory board phases. A phase's **Tools** section lists every session tool, grouped by source control, Factory, custom tools and each Mastra Connect connection, with a count of the granted tools and a checkbox that grants or clears a whole group. Mastra Connect tools show only under a live connection. A granted tool that no session gets anymore shows as **Not available** so it can be turned off. **Settings → Tools** gains a **Session tools** list with the same tools and the board phases that grant each one.

**Breaking:** `BoardSettingsHost` takes a required `toolCatalog`, and the phase settings panel takes `toolCatalog` instead of `phaseTools`. `PHASE_TOOLS` and `PanelPhaseTool` are removed.
