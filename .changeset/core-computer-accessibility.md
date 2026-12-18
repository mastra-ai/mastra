---
'@mastra/core': minor
---

Added an optional `accessibility` part to `SandboxComputer`. When a workspace sandbox's computer exposes it, the workspace also emits `mastra_workspace_computer_accessibility_tree`, `mastra_workspace_computer_accessibility_act` and `mastra_workspace_computer_accessibility_set_text`, so agents can read a desktop's control tree and operate controls by ref instead of by pixels. New exports: `supportsComputerAccessibility`, `AccessibilityRefError` and the accessibility types.

```ts
import { supportsComputerAccessibility } from '@mastra/core/workspace';

if (supportsComputerAccessibility(sandbox)) {
  const tree = await sandbox.computer.accessibility.getTree({ maxDepth: 10 });
  const save = tree.nodes.find(node => node.role === 'push button' && node.name === 'Save');
  if (save) await sandbox.computer.accessibility.act(save.ref, 'click');
}
```
