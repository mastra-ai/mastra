---
'@mastra/playground-ui': minor
---

Added a grouped tool picker for Factory board phases. A phase's **Tools** section lists every session tool, grouped by source control, Factory, each Factory integration, custom tools and each Mastra Connect connection, with each tool switched on when the phase's sessions can call it, a count per group, and a checkbox that turns a whole group on or off. Turning a tool off in one phase grants it to the phase's siblings, and the editor says under each tool which phases may call it. A phase's exit tool, and a tool only that phase may call, stay switched on. A board with one working phase says its sessions get every tool. Mastra Connect tools show only under a live connection. A granted tool that no session gets anymore shows as **Not available** so it can be turned off. **Settings → Tools** gains a **Session tools** list with the same tools and the board phases that grant each one.

**Breaking:** `BoardSettingsHost` takes a required `toolCatalog`, and the phase settings panel takes `toolCatalog` instead of `phaseTools`, with `onTools` receiving the new grants of every phase that changes (`PhaseToolChanges`). `PHASE_TOOLS` and `PanelPhaseTool` are removed.

```tsx
// Before: the panel offered a fixed list and reported this phase's tools.
<PhaseSettingsPanel
  {...otherProps}
  phaseTools={PHASE_TOOLS}
  onTools={(tools: string[]) => updatePhase(phase.key, { tools })}
/>

// After: pass the catalog your host loads, and apply the grants of every phase that changes.
<PhaseSettingsPanel
  {...otherProps}
  toolCatalog={toolCatalog}
  onTools={(changes: PhaseToolChanges) =>
    setPhases(phases => phases.map(p => (changes.has(p.key) ? { ...p, tools: changes.get(p.key) ?? null } : p)))
  }
/>
```
