---
'@mastra/playground-ui': minor
---

Added `PanelToggleButton` in `@mastra/playground-ui/resize/panel-toggle-button`: the ghost button that hides or shows a side panel, with its tooltip and optional shortcut. The threads panel's hide button and a collapsed panel's expand button now use it, so every panel toggle looks and behaves the same.

```tsx
import { PanelToggleButton } from '@mastra/playground-ui/resize/panel-toggle-button';

<PanelToggleButton side="left" label="Hide threads panel" shortcut="{" onClick={panel.collapse} />
```
